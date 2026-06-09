/**
 * App.tsx — Morph Web 主界面（spatial grid + session view）
 *
 * ⚠️  ARCHITECTURE LOCKED (2026-04-05) — 能不改就不要改 ⚠️
 * TTY pane 打开流程：getPreloadedMessages → subscribeTTY → live updates
 * 预加载是消除延迟的关键，不要删掉或绕过。
 */
import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import { useQuery, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence, useMotionValue } from 'framer-motion';
import { connect, send, interrupt, interruptSession, clearSession, setCurrentTab, fetchSessions, onMessage, onState, onCompact, getState, sendToSession, resumeSession, isSessionAlive, loadHistory, subscribe, subscribeSessionMessages, unsubscribeSessionMessages, addRelay, registerSession, approvePermission, denyPermission, stopSession, sendToTTY, sendRawKeyToTTY, subscribeTTY, isTTYId, parseTTYId, onLayoutUpdate, getPreloadedMessages, type Message, type PtySection, type RelayConfig } from './lib/connection';
import Sketch from './components/Sketch';
import { diagnose, onHealthChange, noteWS, type Diagnosis } from './lib/health';
import { outbox, type OutboxEntry } from './lib/outbox';
import { onDirectSendAck } from './lib/connection';
import { clientLog } from './lib/clientlog';

// Cache-bust canvas.html per build (not per page load) — allows HTTP caching across reloads
declare const __BUILD_TIME__: string;
const BUILD_TS = typeof __BUILD_TIME__ !== 'undefined' ? __BUILD_TIME__ : Date.now().toString(36);

// Strip ANSI/terminal escapes for phone rendering
function stripTermEscapesForRender(s: string): string {
  // Step 0: find the last full screen redraw and start from there
  // Claude TUI redraws with \x1b[H (cursor home) or \x1b[?1049h (alternate screen)
  // This discards old animation frames and only keeps the current screen
  const lastAltScreen = s.lastIndexOf('\x1b[?1049h');
  const lastCursorHome = s.lastIndexOf('\x1b[H\x1b[2J'); // home + clear screen
  const lastRedraw = Math.max(lastAltScreen, lastCursorHome);
  if (lastRedraw > 0 && lastRedraw < s.length - 50) {
    s = s.slice(lastRedraw);
  }

  // Step 1: strip ANSI escape sequences (comprehensive)
  let cleaned = s
    .replace(/\x1b\[[\x20-\x3f]*[\x40-\x7e]/g, '') // ALL CSI sequences (includes ?/>/= prefixed)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC sequences (BEL or ST terminated)
    .replace(/\x1b[()][AB012]/g, '')               // charset selection
    .replace(/\x1b[\x20-\x2f]*[\x40-\x7e]/g, '') // other ESC sequences
    // Remove control chars EXCEPT \r (0x0d) and \n (0x0a) — \r is needed for overwrite processing
    .replace(/[\x00-\x09\x0b\x0c\x0e-\x1f]/g, '');

  // Step 2: normalize \r\n → \n, then process standalone \r as "overwrite from column 0"
  cleaned = cleaned.replace(/\r\n/g, '\n');
  cleaned = cleaned.split('\n').map(line => {
    if (!line.includes('\r')) return line;
    // Simulate carriage return: \r moves cursor to column 0, subsequent chars overwrite
    const chars: string[] = [];
    let col = 0;
    for (const ch of line) {
      if (ch === '\r') {
        col = 0;
      } else {
        if (col < chars.length) {
          chars[col] = ch;
        } else {
          while (chars.length < col) chars.push(' ');
          chars.push(ch);
        }
        col++;
      }
    }
    return chars.join('');
  }).join('\n');

  // Step 3: strip TUI chrome and noise
  cleaned = cleaned
    .replace(/\??\d{2,}[hl]/g, '')               // leftover mode params
    .replace(/>[0-9]+[uq]/g, '')                   // leftover CSI params (>1u, >0q)
    .replace(/<[0-9]+u/g, '')                      // leftover CSI params (<1u)
    .replace(/^.*⏵⏵.*$/gm, '')                    // bypass permissions line
    .replace(/^.*(?:shift\+tab|esc to interrupt|to cycle|auto mode).*$/gim, '') // TUI tips
    .replace(/^\s*[─━]{3,}\s*$/gm, '')            // horizontal rules
    .replace(/^\s*[\u2800-\u28FF]+\s*$/gm, '')    // braille loading blocks
    // Spinner lines: ✢✳✶✻✽ followed by any spinner word
    .replace(/^[·✢✳✶✻✽●]+.*….*$/gim, '')
    // Claude header: ▐▛███▜▌ClaudeCode...
    .replace(/^.*[▐▛███▜▌]+.*ClaudeCode.*$/gm, '')
    // "Tip:" lines (with possible leading whitespace)
    .replace(/^\s*Tip:.*$/gm, '')
    // "Claude Code has switched..." lines
    .replace(/^\s*Claude\s*Code\s*has\s*switched.*$/gim, '')
    // Garbled TUI: "steerClaudeinreal-time" etc
    .replace(/^.*steer\s*Claude.*$/gim, '')
    // "(thinking with ...)" status lines
    .replace(/^\s*\(thinking\s+with\s+.*\)$/gm, '')
    // control+v tips
    .replace(/^\s*control\+v.*$/gim, '')
    // Generic spinner: single capitalized word ending with … (Flambéing…, Channelling…, etc.)
    .replace(/^\s*[A-Z][a-zé]+…(\s*\(thinking.*\))?\s*$/gm, '');

  return cleaned.replace(/\n{3,}/g, '\n\n').trim();
}

// ── PTY segment parser: same visual as JSONL rendering, different data source ──
interface PtySegment { type: 'user' | 'text' | 'tool'; content: string; name?: string }
const PTY_TOOL_RE = /^⏺\s*(Bash|Read|Edit|Write|Glob|Grep|Agent|Skill|ToolSearch|WebFetch|WebSearch|NotebookEdit|Task\w+|Enter\w+|Exit\w+|AskUser\w+)/;

function parsePtySegments(cleaned: string): PtySegment[] {
  const lines = cleaned.split('\n');
  const segments: PtySegment[] = [];
  let cur: PtySegment | null = null;

  const flush = () => {
    if (!cur) return;
    cur.content = cur.content.trim();
    if (cur.content || cur.type === 'user') segments.push(cur);
    cur = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();

    // Skip chrome: header block chars, tips, version notifications, spinner lines
    if (/^[▜▝▘▌█▛▞▚░▒▓▐]+/.test(trimmed)) continue;
    if (/^[·✢✳✶✻✽●]+/.test(trimmed)) continue;
    // Claude TUI chrome: tips, version, status, spinner words
    if (/^Tip:/i.test(trimmed)) continue;
    if (/^Claude\s*Code\s*has/i.test(trimmed)) continue;
    if (/^\(thinking\b/.test(trimmed)) continue;
    if (/^control\+v/i.test(trimmed)) continue;
    // Generic spinner: single capitalized word ending with … (Flambéing…, Channelling…, etc.)
    if (/^[A-Z][a-zéè]+…/.test(trimmed)) continue;
    // Skip spinner fragments: very short lines (≤4 chars) that aren't meaningful markers
    if (trimmed.length <= 4 && !/^[❯⏺⎿>]/.test(trimmed)) continue;
    // Skip garbled TUI chrome (no spaces = cursor-addressed concatenation)
    if (trimmed.length > 10 && !trimmed.includes(' ') && /[a-z]{3,}[A-Z]/.test(trimmed)) continue;
    // Skip garbled TUI text containing "steer" or "real-time" (mangled tip)
    if (/steer\w*Claude|real-time/i.test(trimmed) && !trimmed.startsWith('❯')) continue;
    if (!trimmed) { if (cur) cur.content += '\n'; continue; }

    // User prompt: ❯
    if (trimmed.startsWith('❯')) {
      flush();
      const text = trimmed.slice(1).trim();
      if (text) { segments.push({ type: 'user', content: text }); }
      continue;
    }

    // Tool call: ⏺ + known tool name
    const toolMatch = trimmed.match(PTY_TOOL_RE);
    if (toolMatch) {
      flush();
      const after = trimmed.slice(trimmed.indexOf(toolMatch[1]) + toolMatch[1].length).replace(/^\s*\(?/, '').replace(/\)?\s*$/, '');
      cur = { type: 'tool', name: toolMatch[1], content: after };
      continue;
    }

    // Claude text: ⏺ + non-tool text
    if (trimmed.startsWith('⏺')) {
      flush();
      cur = { type: 'text', content: trimmed.slice(1).trim() };
      continue;
    }

    // ⎿ continuation — append to current segment
    if (trimmed.startsWith('⎿')) {
      const inner = trimmed.slice(1).trim();
      if (cur) { cur.content += '\n' + inner; }
      continue;
    }

    // Indented line — belongs to current block
    if (cur && (line.startsWith(' ') || line.startsWith('\t'))) {
      cur.content += '\n' + line;
      continue;
    }

    // Standalone line — start new text segment
    flush();
    cur = { type: 'text', content: trimmed };
  }
  flush();

  // Post-process: strip TUI chrome lines from within segment content
  const TUI_CHROME_RE = /^\s*(Tip:|Claude\s*Code\s*has|control\+v|\(thinking\s+with|[A-Z][a-zéè]+…)/;
  for (const seg of segments) {
    if (seg.type === 'text') {
      seg.content = seg.content.split('\n').filter(l => !TUI_CHROME_RE.test(l.trim())).join('\n').trim();
    }
  }
  return segments.filter(s => s.content.trim());
}

// Module-level constant — avoids array allocation on every render
const IDLE_WORDS =['thinking...', 'pondering...', 'wondering...', 'reasoning...', 'considering...', 'analyzing...', 'processing...'];

// ─── Theme ───
type Theme = 'dark' | 'light' | 'sunny' | 'brutalist' | 'onyx' | 'clay' | 'terminal' | 'noir' | 'stone' | 'rust';
const THEME_META: Record<Theme, string> = { dark: '#0a0a0a', light: '#f5f0eb', sunny: '#f4ede1', brutalist: '#e8e4e0', onyx: '#28241e', clay: '#d8d0c8', terminal: '#000000', noir: '#0a0a0a', stone: '#c8c0b4', rust: '#120e0a' };
function getTheme(): Theme { const t = localStorage.getItem('morph-theme'); return (t && t in THEME_META) ? t as Theme : 'dark'; }
function setThemeGlobal(t: Theme) {
  localStorage.setItem('morph-theme', t);
  document.documentElement.setAttribute('data-theme', t);
  const meta = document.getElementById('meta-theme-color') as HTMLMetaElement | null;
  if (meta) meta.content = THEME_META[t];
  // Notify canvas iframe
  document.querySelectorAll('iframe').forEach(f => {
    try { f.contentWindow?.postMessage({ action: 'theme.set', theme: t }, '*'); } catch {}
  });
}

// ─── Remote debug logger — sends to relay /v2/debug/log, read via /v2/debug/logs ───
const _dbgQueue: string[] = [];
let _dbgTimer: ReturnType<typeof setTimeout> | null = null;
function dbg(msg: string) {
  if (localStorage.getItem('morph-debug-enabled') !== 'true') return; // skip entirely when disabled
  const ts = new Date().toLocaleTimeString('en', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3 } as any);
  _dbgQueue.push(`${ts} ${msg}`);
  // Lazy flush: only schedule when there's data, no polling when idle
  if (!_dbgTimer) {
    _dbgTimer = setTimeout(() => {
      _dbgTimer = null;
      if (_dbgQueue.length === 0) return;
      const batch = _dbgQueue.splice(0);
      const relay = localStorage.getItem('morph-relay-url') || '';
      const token = localStorage.getItem('morph-auth') || '';
      fetch(`${relay}/v2/debug/log`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({ lines: batch }),
      }).catch(() => {});
    }, 2000);
  }
}

// ─── Shared send flow: attachments + fire-and-forget upload ───
function useSendFlow(sendFn: (msg: string) => void, relayConfig?: { relayUrl?: string; relayToken?: string }) {
  const [pendingSketch, setPendingSketch] = useState<{ dataUrl: string; bounds: { x: number; y: number; w: number; h: number } } | null>(null);
  const [pendingFile, setPendingFile] = useState<{ path: string; isImage: boolean } | null>(null);
  const [attachMenu, setAttachMenu] = useState(false);
  const [sketchOpen, setSketchOpen] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isUploading, setIsUploading] = useState(false);

  // Refs so async handlers always use current relay config without stale closure
  const relayUrlRef = useRef(relayConfig?.relayUrl);
  const relayTokenRef = useRef(relayConfig?.relayToken);
  relayUrlRef.current = relayConfig?.relayUrl;
  relayTokenRef.current = relayConfig?.relayToken;

  const handleSend = useCallback((text: string) => {
    // Pass /clear through to sendFn — session onSend handles it; main handleSend catches it before reaching here
    const sketch = pendingSketch;
    const file = pendingFile;
    setPendingSketch(null);
    setPendingFile(null);

    if (text === '/clear') { sendFn(text); return; }

    (async () => {
      let prefix = '';
      if (sketch) {
        const b64 = sketch.dataUrl.split(',')[1];
        const { x, y, w, h } = sketch.bounds;
        try {
          const token = relayTokenRef.current || localStorage.getItem('morph-auth') || '';
          const base = relayUrlRef.current || '';
          const res = await fetch(`${base}/v2/claude/upload`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ filename: `sketch-${Date.now()}.png`, base64: b64, mime: 'image/png' }),
          });
          const data = await res.json();
          if (data.path) prefix += `[Sketch annotation at screen position: x=${Math.round(x)}%, y=${Math.round(y)}%, w=${Math.round(w)}%, h=${Math.round(h)}%]\nImage: ${data.path}\n`;
        } catch {}
      }
      if (file) {
        prefix += file.isImage ? `Look at this image: ${file.path}\n` : `Read this file: ${file.path}\n`;
      }
      sendFn(prefix ? (prefix + (text ? `\n${text}` : '')).trim() : text);
    })();
  }, [sendFn, pendingSketch, pendingFile]);

  // Persistent hidden file input — created once on mount, never re-created.
  // iOS PWA is unreliable with dynamically-created inputs; a persistent DOM element is required.
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const setPendingFileRef = useRef(setPendingFile);
  setPendingFileRef.current = setPendingFile;
  const setUploadErrorRef = useRef(setUploadError);
  setUploadErrorRef.current = setUploadError;
  const setIsUploadingRef = useRef(setIsUploading);
  setIsUploadingRef.current = setIsUploading;

  useEffect(() => {
    const makeInput = (accept: string) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = accept;
      input.style.cssText = 'position:fixed;top:-9999px;left:-9999px;width:1px;height:1px;opacity:0';
      document.body.appendChild(input);
      return input;
    };

    const photoInput = makeInput('image/*');
    const fileInput = makeInput('.pdf,.md,.txt,.csv,.json,.py,.js,.ts,.jsx,.tsx');
    photoInputRef.current = photoInput;
    fileInputRef.current = fileInput;

    const handleChange = (input: HTMLInputElement) => async () => {
      const f = input.files?.[0];
      input.value = ''; // reset so same file can be re-selected
      if (!f) return;
      setIsUploadingRef.current(true);
      const b64: string = await new Promise(r => {
        const rd = new FileReader();
        rd.onload = () => r((rd.result as string).split(',')[1]);
        rd.readAsDataURL(f);
      });
      try {
        const token = relayTokenRef.current || localStorage.getItem('morph-auth') || '';
        const base = relayUrlRef.current || '';
        const res = await fetch(`${base}/v2/claude/upload`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: f.name, base64: b64, mime: f.type }),
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          const msg = errText ? errText.slice(0, 100) : `HTTP ${res.status}`;
          console.error('[upload]', res.status, msg);
          setUploadErrorRef.current(msg);
          return;
        }
        const data = await res.json();
        if (data.path) {
          setPendingFileRef.current({ path: data.path, isImage: f.type.startsWith('image/') });
        } else {
          const msg = data.error || 'no path returned';
          console.error('[upload] no path:', msg);
          setUploadErrorRef.current(msg);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[upload]', msg);
        setUploadErrorRef.current(msg);
      } finally {
        setIsUploadingRef.current(false);
      }
    };

    const photoHandler = handleChange(photoInput);
    const fileHandler = handleChange(fileInput);
    photoInput.addEventListener('change', photoHandler);
    fileInput.addEventListener('change', fileHandler);
    return () => {
      photoInput.removeEventListener('change', photoHandler);
      fileInput.removeEventListener('change', fileHandler);
      document.body.removeChild(photoInput);
      document.body.removeChild(fileInput);
    };
  }, []);

  const uploadFile = useCallback((accept: string) => {
    // Use pre-configured inputs — no accept mutation at click time (eliminates iOS delay)
    const input = accept === 'image/*' ? photoInputRef.current : fileInputRef.current;
    if (!input) return;
    input.click(); // click synchronously in user gesture — MUST be before any state update
    setAttachMenu(false);
  }, []);

  const handleSketchInsert = useCallback((dataUrl: string, bounds: { x: number; y: number; w: number; h: number }) => {
    setSketchOpen(false);
    setPendingSketch({ dataUrl, bounds });
  }, []);

  const clearPending = useCallback(() => { setPendingSketch(null); setPendingFile(null); }, []);
  const toggleAttach = useCallback(() => setAttachMenu(v => !v), []);

  return {
    pendingSketch, pendingFile, attachMenu, sketchOpen,
    setSketchOpen, setAttachMenu,
    handleSend, uploadFile, handleSketchInsert, clearPending, toggleAttach,
    uploadError, clearUploadError: () => setUploadError(null), isUploading,
  };
}

// ─── Password Gate ───
const PASS_KEY = 'morph-auth';

function PasswordGate({ onAuth }: { onAuth: () => void }) {
  const [pass, setPass] = useState('');
  const [error, setError] = useState('');
  const handleSubmit = async () => {
    try {
      const res = await fetch('/v2/claude/active', { headers: { 'Authorization': `Bearer ${pass}` } });
      if (res.ok) { localStorage.setItem(PASS_KEY, pass); onAuth(); }
      else setError('Wrong password');
    } catch { setError('Connection failed'); }
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', gap: 16, padding: 20 }}>
      <div style={{ color: 'var(--text-primary)', fontSize: 48, fontFamily: "'CloisterBlack', serif", opacity: 0.8 }}>M</div>
      <div style={{ color: 'var(--text-secondary)', fontSize: 14, marginTop: -8 }}>Morph</div>
      <input type="password" value={pass}
        onChange={e => { setPass(e.target.value); setError(''); }}
        onKeyDown={e => { if (e.key === 'Enter') handleSubmit(); }}
        placeholder="Password"
        style={{ width: '100%', maxWidth: 300, padding: '12px 16px', borderRadius: 12, border: '1px solid var(--border-input)', backgroundColor: 'var(--bg-card)', color: 'var(--text-primary)', fontSize: 16, outline: 'none', textAlign: 'center' }}
      />
      {error && <div style={{ color: 'var(--danger)', fontSize: 14 }}>{error}</div>}
      <button onClick={handleSubmit} style={{ padding: '10px 32px', borderRadius: 12, border: 'none', backgroundColor: 'var(--bg-input)', color: 'var(--text-primary)', fontSize: 16, cursor: 'pointer' }}>Enter</button>
    </div>
  );
}

// ─── Collapsible Block ───
function Collapsible({ label, preview, content, color }: { label: string; preview?: string; content: string; color: string }) {
  const [open, setOpen] = useState(false);
  const touchY = useRef<number | null>(null);
  const toggle = () => setOpen(o => !o);
  return (
    <div style={{ marginBottom: 2, overflow: 'hidden', maxWidth: '100%' }}>
      <div style={{ color, fontSize: 13, fontFamily: 'Menlo, monospace', lineHeight: '20px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', userSelect: 'none', WebkitUserSelect: 'none' as any, padding: '0 12px' }}>
        <span
          onTouchStart={(e) => { touchY.current = e.touches[0].clientY; }}
          onTouchEnd={(e) => { e.preventDefault(); if (touchY.current !== null && Math.abs((e.changedTouches[0]?.clientY ?? touchY.current) - touchY.current) < 10) toggle(); touchY.current = null; }}
          onPointerDown={(e) => { if (e.pointerType === 'mouse') { e.preventDefault(); toggle(); } }}
          style={{ cursor: 'pointer', touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' as any, padding: '8px 16px 8px 0', margin: '-8px -16px -8px 0', display: 'inline-block' }}
        >{open ? '▾' : '▸'} {label}</span>{!open && preview ? `: ${preview}` : ''}
      </div>
      {open && <pre style={{ color, opacity: 0.7, fontSize: 13, fontFamily: 'Menlo, monospace', lineHeight: '16px', whiteSpace: 'pre-wrap', wordBreak: 'break-all', overflow: 'hidden', maxWidth: '100%', margin: 0, padding: '0 12px 0 28px', userSelect: 'none', WebkitUserSelect: 'none' as any }}>{
        content.split('\n').map((line, i, arr) => (
          <React.Fragment key={i}><span data-sel style={{ userSelect: 'text', WebkitUserSelect: 'text' } as any}>{renderInlineMd(line)}</span>{i < arr.length - 1 && '\n'}</React.Fragment>
        ))
      }</pre>}
    </div>
  );
}

// ─── Inline Markdown ───
// Renders **bold**, *italic*, `code`, ~~strike~~ as React elements. No block-level markdown.
// 2026-05-27 file-path linkify: absolute path under $HOME-ish prefixes
// (/Users, /home, /tmp, /var, /private, /opt) ending in an extension becomes
// a clickable token. Tap → window.__morphOpenFilePreview(path) → modal.
const FILE_PATH_RE_SRC = '\\/(?:Users|home|tmp|var|private|opt)\\/[\\w./\\-]+\\.[A-Za-z0-9]+';

function FilePathLink({ path }: { path: string }) {
  const short = path.length > 36 ? '…' + path.slice(-34) : path;
  return (
    <span
      data-testid="file-path-link"
      data-path={path}
      onClick={(e) => {
        e.stopPropagation();
        const open = (window as any).__morphOpenFilePreview;
        if (typeof open === 'function') open(path);
      }}
      style={{
        // Design tokens — no hardcoded colors.
        color: 'var(--accent)',
        textDecoration: 'underline',
        textDecorationThickness: 1,
        textUnderlineOffset: 2,
        fontFamily: 'Menlo, monospace',
        cursor: 'pointer',
        pointerEvents: 'auto',
        wordBreak: 'break-all',
      }}
    >
      {short}
    </span>
  );
}

function renderInlineMd(text: string): React.ReactNode {
  // Split by inline patterns, preserving delimiters
  const parts: React.ReactNode[] = [];
  // Regex: **bold** | *italic* | `code` | ~~strike~~ | file-path
  // The path alternative is intentionally LAST so markdown delimiters win
  // when they wrap a path (e.g. `**/Users/x/foo.py**` renders as bold-then-path).
  const re = new RegExp(`(\\*\\*(.+?)\\*\\*|\\*(.+?)\\*|\`([^\`]+)\`|~~(.+?)~~|(${FILE_PATH_RE_SRC}))`, 'g');
  let last = 0;
  let m: RegExpExecArray | null;
  let key = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    if (m[2] != null) parts.push(<strong key={key++}>{m[2]}</strong>);
    else if (m[3] != null) parts.push(<em key={key++}>{m[3]}</em>);
    else if (m[4] != null) parts.push(<code key={key++} style={{ background: 'rgba(255,255,255,0.08)', borderRadius: 3, padding: '1px 4px', fontSize: '0.9em' }}>{m[4]}</code>);
    else if (m[5] != null) parts.push(<s key={key++}>{m[5]}</s>);
    else if (m[6] != null) parts.push(<FilePathLink key={key++} path={m[6]} />);
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts.length === 1 && typeof parts[0] === 'string' ? parts[0] : <>{parts}</>;
}

// ─── Markdown pipe-table rendering (r5) ───
// Detect `| a | b |` + `|---|---|` separator blocks and render as real
// HTML <table>, wrapped in <div overflowX:auto> so wide tables scroll
// INSIDE the table block — the surrounding terminal/scrollRef overflow
// stays untouched (per the r4 revert).

const PIPE_SEPARATOR_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/;

type TableBlock = { kind: 'table'; start: number; end: number; align: ('left'|'right'|'center')[]; header: string[]; rows: string[][] };

function _splitPipeRow(line: string): string[] {
  // Strip optional outer `|` on both sides, then split on the remaining
  // `|` and trim each cell. Escaping `\|` is not supported (rare in
  // terminal pane content; markdown spec says it's `\\|` source-side
  // which already arrives as `|` here — out of scope).
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map(c => c.trim());
}

function _parseAlignFromSeparator(sep: string): ('left'|'right'|'center')[] {
  return _splitPipeRow(sep).map(cell => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });
}

function _findTableBlocks(lines: string[]): TableBlock[] {
  const out: TableBlock[] = [];
  for (let i = 0; i < lines.length - 1; i++) {
    const header = lines[i];
    const sep = lines[i + 1];
    if (!header.includes('|')) continue;
    if (!PIPE_SEPARATOR_RE.test(sep)) continue;
    const headerCells = _splitPipeRow(header);
    const align = _parseAlignFromSeparator(sep);
    if (headerCells.length < 2 || align.length < 2) continue;
    // Consume data rows: must contain `|` and have ≥ headerCells.length−1 splits
    // (loose — terminal output may misalign trailing borders).
    const rows: string[][] = [];
    let j = i + 2;
    while (j < lines.length) {
      const ln = lines[j];
      if (ln.trim() === '' || !ln.includes('|')) break;
      rows.push(_splitPipeRow(ln));
      j++;
    }
    if (rows.length === 0) continue;  // require at least one data row
    out.push({ kind: 'table', start: i, end: j - 1, align, header: headerCells, rows });
    i = j - 1;  // jump past this block on next iter
  }
  return out;
}

function MarkdownTable({ block }: { block: TableBlock }) {
  // Render as real HTML table. Container scrolls horizontally so wide
  // tables don't push the parent message row past the viewport.
  const containerStyle: React.CSSProperties = {
    overflowX: 'auto',
    maxWidth: '100%',
    margin: '6px 12px',
    WebkitOverflowScrolling: 'touch' as any,
    userSelect: 'text' as const,
    WebkitUserSelect: 'text' as any,
  };
  const tableStyle: React.CSSProperties = {
    borderCollapse: 'collapse',
    fontFamily: 'inherit',
    fontSize: '13px',
    lineHeight: '18px',
    minWidth: 'max-content',  // let columns set their natural width; container handles scroll
  };
  const cellBase: React.CSSProperties = {
    // r5-polish (260526): --border alone (rgba alpha 0.07-0.10 across themes)
    // washed out at 13px font size — user reported edges invisible. Bumped to
    // --text-tertiary which is the codebase's standard "visible-but-subtle"
    // token (consistent contrast across all 5 themes vs hard-coding rgba).
    padding: '7px 11px',
    borderBottom: '1px solid var(--text-tertiary)',
    whiteSpace: 'nowrap',  // mobile readability — cell stays on one line, container scrolls
  };
  return (
    <div style={containerStyle} data-sel>
      <table style={tableStyle}>
        <thead>
          <tr>
            {block.header.map((cell, ci) => (
              <th key={ci} style={{
                ...cellBase,
                textAlign: block.align[ci] || 'left',
                fontWeight: 600,
                // 3px (was 2px) + --text-secondary (stronger than the body
                // --text-tertiary) so the header→body break reads at a glance.
                borderBottom: '3px solid var(--text-secondary)',
                background: 'rgba(255,255,255,0.03)',
              }}>{renderInlineMd(cell)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {block.rows.map((row, ri) => (
            <tr key={ri}>
              {block.header.map((_, ci) => (
                <td key={ci} style={{
                  ...cellBase,
                  textAlign: block.align[ci] || 'left',
                }}>{renderInlineMd(row[ci] ?? '')}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Render message body with markdown pipe-tables hoisted into <MarkdownTable>.
// Non-table lines fall back to the existing per-line render (blank → 10px
// spacer; otherwise renderInlineMd inside <span>). Use this from both the
// text-message render path AND the pty-segment text render path.
function renderMessageBody(content: string, sel: React.CSSProperties): React.ReactNode[] {
  const lines = content.split('\n');
  const tables = _findTableBlocks(lines);
  const tableStart = new Map<number, TableBlock>();
  const skipUntil = new Map<number, number>();
  for (const t of tables) {
    tableStart.set(t.start, t);
    skipUntil.set(t.start, t.end);
  }
  const out: React.ReactNode[] = [];
  let key = 0;
  let i = 0;
  while (i < lines.length) {
    const t = tableStart.get(i);
    if (t) {
      out.push(<MarkdownTable key={`tbl${key++}`} block={t} />);
      i = (skipUntil.get(i) as number) + 1;
      continue;
    }
    const line = lines[i];
    if (line === '') {
      out.push(<div key={`b${key++}`} style={{ height: '10px', userSelect: 'none', WebkitUserSelect: 'none' } as any} />);
    } else {
      out.push(<span key={`s${key++}`} style={sel} data-sel>{renderInlineMd(line)}</span>);
    }
    i++;
  }
  return out;
}

// ─── Message Row ───
const MessageRow = React.memo(function MessageRow({ msg }: { msg: Message }) {
  // Outer div is non-selectable block; only inner <span> is selectable.
  // Prevents iOS from selecting entire block when touch lands on left padding.
  const monoOuter = { fontFamily: 'Menlo, monospace', fontSize: 14, lineHeight: '20px', overflow: 'hidden' as const, maxWidth: '100%', userSelect: 'none' as const, WebkitUserSelect: 'none' as any } as const;
  const sel = { userSelect: 'text' as const, WebkitUserSelect: 'text' as any, display: 'block' as const, padding: '0 12px' } as const;
  switch (msg.type) {
    case 'text':
      return msg.role === 'user'
        ? <div style={{ ...monoOuter, color: 'var(--success)', marginBottom: 3, opacity: msg.pending ? 0.5 : 1 }}><span style={sel} data-sel>&gt; {msg.content}</span></div>
        : <div style={{ ...monoOuter, color: 'var(--text-primary)', marginBottom: 3, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{
            renderMessageBody(msg.content, sel)
          }</div>;
    case 'pty': {
      const cleaned = stripTermEscapesForRender(msg.content);
      const segments = parsePtySegments(cleaned);
      if (segments.length === 0) return null;
      return <>{segments.map((seg, i) => {
        switch (seg.type) {
          case 'user':
            return <div key={i} style={{ ...monoOuter, color: 'var(--success)', marginBottom: 3 }}>
              <span style={sel} data-sel>&gt; {seg.content}</span>
            </div>;
          case 'tool':
            return <Collapsible key={i} label={seg.name || 'tool'} preview={seg.content.slice(0, 80).replace(/\n/g, ' ')} content={seg.content} color="var(--text-tertiary)" />;
          case 'text':
            return <div key={i} style={{ ...monoOuter, color: 'var(--text-primary)', marginBottom: 3, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{
              renderMessageBody(seg.content, sel)
            }</div>;
          default: return null;
        }
      })}</>;
    }
    case 'thinking':
      return <Collapsible label="thinking" preview={msg.content.slice(0, 60)} content={msg.content} color="var(--text-tertiary)" />;
    case 'tool':
      return <Collapsible label={msg.name || 'tool'} preview={msg.content.slice(0, 80).replace(/\n/g, ' ')} content={msg.content} color="var(--text-tertiary)" />;
    case 'tool_result':
      return <Collapsible label="result" preview={msg.content.slice(0, 80).replace(/\n/g, ' ')} content={msg.content.length > 2000 ? msg.content.slice(0, 2000) + '\n...' : msg.content} color="var(--text-tertiary)" />;
    case 'status':
      return msg.content.length > 120
        ? <Collapsible label="status" preview={msg.content.slice(0, 80).replace(/\n/g, ' ')} content={msg.content} color="var(--text-tertiary)" />
        : <div style={{ ...monoOuter, color: 'var(--text-tertiary)', textAlign: 'center', marginTop: 4, marginBottom: 4 }}><span style={sel} data-sel>{msg.content}</span></div>;
    case 'error':
      return msg.content.length > 120
        ? <Collapsible label="error" preview={msg.content.slice(0, 80).replace(/\n/g, ' ')} content={msg.content} color="var(--danger)" />
        : <div style={{ ...monoOuter, color: 'var(--danger)', marginBottom: 3 }}><span style={sel} data-sel>{msg.content}</span></div>;
    case 'permission' as any:
      return <div style={{ ...monoOuter, color: 'var(--warning)', marginBottom: 3, fontSize: 12 }}>
        <span style={sel} data-sel>{msg.pending !== false ? '-- awaiting approval --' : '-- approved --'}</span>
      </div>;
    default: return null;
  }
});

// ─── Permission Banner — approve/deny tool execution ───
function PermissionBanner({ messages, sessionId }: { messages: Message[]; sessionId: string }) {
  const [handled, setHandled] = useState<Set<string>>(new Set());

  // Find the latest pending permission message that hasn't been handled
  const perm = [...messages].reverse().find(m => m.type === ('permission' as any) && !handled.has(m.id));
  if (!perm) return null;

  let tools: { tool: string; input: any }[] = [];
  try { tools = JSON.parse(perm.content); } catch {}
  const toolName = tools[0]?.tool || 'Tool';
  const preview = tools[0]?.input?.command?.slice(0, 80)
    || tools[0]?.input?.file_path?.split('/').pop()
    || tools[0]?.input?.pattern?.slice(0, 60)
    || '';

  const handleApprove = (e: React.PointerEvent) => {
    e.preventDefault();
    setHandled(prev => new Set(prev).add(perm.id));
    approvePermission(sessionId);
  };
  const handleDeny = (e: React.PointerEvent) => {
    e.preventDefault();
    setHandled(prev => new Set(prev).add(perm.id));
    denyPermission(sessionId);
  };

  return (
    <div style={{
      position: 'absolute', top: 0, left: 0, right: 0, zIndex: 20,
      padding: '12px 14px', display: 'flex', alignItems: 'center', gap: 10,
      backgroundColor: 'var(--bg-elevated)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
      borderBottom: '1px solid rgba(255,180,48,0.3)',
    }}>
      <div style={{ flex: 1, overflow: 'hidden', minWidth: 0 }}>
        <div style={{ color: 'var(--warning)', fontSize: 13, fontWeight: 600, fontFamily: 'Menlo, monospace' }}>
          {toolName}
        </div>
        {preview && <div style={{ color: 'var(--text-secondary)', fontSize: 11, fontFamily: 'Menlo, monospace', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', marginTop: 2 }}>
          {preview}
        </div>}
      </div>
      <button onPointerDown={handleDeny} style={{
        padding: '8px 16px', borderRadius: 8, cursor: 'pointer', flexShrink: 0,
        border: '1px solid var(--danger-border)', backgroundColor: 'var(--danger-bg)',
        color: 'var(--danger)', fontSize: 14, fontWeight: 700,
        fontFamily: '-apple-system, system-ui, sans-serif',
        touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent',
      }}>Deny</button>
      <button onPointerDown={handleApprove} style={{
        padding: '8px 20px', borderRadius: 8, cursor: 'pointer', flexShrink: 0,
        border: '1px solid var(--success-border)', backgroundColor: 'var(--success-bg)',
        color: 'var(--success)', fontSize: 14, fontWeight: 700,
        fontFamily: '-apple-system, system-ui, sans-serif',
        touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent',
      }}>Approve</button>
    </div>
  );
}

// ─── Terminal Overlay (toggle-able, sits above input bar) ───
function TerminalOverlay({ messages, visible, sessionId }: { messages: Message[]; visible: boolean; sessionId?: string }) {
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const stickRef = React.useRef(true); // auto-scroll when near bottom
  // Drives the Gemini-style floating jump-to-bottom pill: shown only when the
  // user has scrolled up away from the live tail.
  const [atBottom, setAtBottom] = React.useState(true);

  // Auto-scroll to bottom on new messages (if user hasn't scrolled up)
  React.useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) {
      el.scrollTop = el.scrollHeight;
      setAtBottom(true);
    }
  }, [messages.length]);

  const scrollToBottom = React.useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    stickRef.current = true;
    setAtBottom(true);
  }, []);

  // iOS Safari: when selection handle escapes a [data-sel] span into a parent
  // non-selectable div, clear the runaway selection immediately.
  React.useEffect(() => {
    let clearing = false;
    function guard() {
      if (clearing) return;
      const sel = document.getSelection();
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
      const r = sel.getRangeAt(0);
      const sEl = r.startContainer.nodeType === Node.TEXT_NODE ? (r.startContainer as Text).parentElement : r.startContainer as Element;
      const eEl = r.endContainer.nodeType === Node.TEXT_NODE ? (r.endContainer as Text).parentElement : r.endContainer as Element;
      const sIn = sEl?.closest?.('[data-sel]');
      const eIn = eEl?.closest?.('[data-sel]');
      // Only act when anchor escaped span but is still inside terminal container
      const container = scrollRef.current;
      if ((!sIn || !eIn) && container && container.contains(r.startContainer)) {
        dbg(`SEL-GUARD: escaped → clear (startSel=${!!sIn} endSel=${!!eIn} len=${sel.toString().length})`);
        clearing = true;
        sel.removeAllRanges();
        setTimeout(() => { clearing = false; }, 50);
      }
    }
    document.addEventListener('selectionchange', guard);
    return () => document.removeEventListener('selectionchange', guard);
  }, []);

  const onScroll = React.useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Stick if within 60px of bottom
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    stickRef.current = near;
    setAtBottom(near);
  }, []);

  if (!visible) return null;
  return (
    // Wrapper provides the non-scrolling positioning context for the floating
    // jump-to-bottom pill (the scroller itself scrolls, so the pill can't live
    // inside it). Inherits the scroller's old flex sizing so layout is unchanged.
    <div style={{ position: 'relative', flex: '1 1 0', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
    <div ref={scrollRef} onScroll={onScroll} data-testid="terminal-scroller" style={{
      flex: '1 1 0', minHeight: 0, overflowY: 'scroll', overflowX: 'hidden',
      display: 'flex', flexDirection: 'column',
      borderTop: '1px solid var(--border)', backgroundColor: 'var(--bg-secondary)',
      WebkitOverflowScrolling: 'touch' as any,
      userSelect: 'none', WebkitUserSelect: 'none' as any,
      WebkitTouchCallout: 'none' as any,
      WebkitTapHighlightColor: 'transparent',
    }}>
      {/* Spacer pushes content to bottom when messages don't fill the container */}
      <div style={{ flex: '1 1 0' }} />
      <div style={{ padding: '8px 0' }}>
        {messages.length === 0
          ? (sessionId && isTTYId(sessionId)
            ? <div style={{ color: 'var(--text-tertiary)', fontSize: 12, textAlign: 'center', padding: 16, fontFamily: 'Menlo, monospace', opacity: 0.6 }}>{parseTTYId(sessionId)}</div>
            : <div style={{ color: 'var(--text-tertiary)', fontSize: 13, textAlign: 'center', padding: 16, fontFamily: 'Menlo, monospace' }}>waiting for session...</div>)
          : messages.map(msg => <MessageRow key={msg.id} msg={msg} />)
        }
      </div>
    </div>
      {/* Gemini-style floating jump-to-bottom (shared component, one source of truth). */}
      <JumpToBottomPill visible={!atBottom} onClick={scrollToBottom} />
    </div>
  );
}

// ─── Input Bar (matches native: dot + attach + terminal toggle + input + send/stop) ───
function InputBar({ onSend, onStop, isProcessing, connected, terminalVisible, onToggleTerminal, hasNew, onAttach, onSketch, pendingSketch, pendingFile, onClearPending, tint, keyboardOpen, isUploading, storageKey }: {
  onSend: (text: string) => void; onStop: () => void; isProcessing: boolean; connected: boolean;
  terminalVisible?: boolean; onToggleTerminal?: () => void; hasNew?: boolean;
  onAttach: () => void;
  onSketch: () => void;
  pendingSketch: string | null;
  pendingFile: 'image' | 'file' | null;
  onClearPending: () => void;
  tint?: 'amber'; // session terminal color
  keyboardOpen?: boolean;
  isUploading?: boolean;
  storageKey?: string; // localStorage key to persist draft text across refresh
}) {
  const [text, setText] = useState(() => (storageKey ? localStorage.getItem(storageKey) || '' : ''));
  const ref = useRef<HTMLTextAreaElement>(null);
  const shiftHeld = useRef(false);

  // Persist draft to localStorage on change
  useEffect(() => {
    if (!storageKey) return;
    if (text) localStorage.setItem(storageKey, text);
    else localStorage.removeItem(storageKey);
  }, [text, storageKey]);

  const canSend = !!(text.trim() || pendingSketch || pendingFile);
  const handleSend = useCallback(() => {
    const t = text.trim();
    if (!t && !pendingSketch && !pendingFile) return;
    onSend(t || '');
    setText('');
    if (storageKey) localStorage.removeItem(storageKey);
    if (ref.current) ref.current.style.height = '36px';
  }, [text, onSend, pendingSketch, pendingFile, storageKey]);

  // Native beforeinput: catches Enter on mobile IME that bypasses React onKeyDown
  const handleSendRef = useRef(handleSend);
  handleSendRef.current = handleSend;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const handler = (e: Event) => {
      const ie = e as InputEvent;
      if ((ie.inputType === 'insertLineBreak' || ie.inputType === 'insertParagraph') && !shiftHeld.current) {
        e.preventDefault();
        handleSendRef.current();
      }
    };
    el.addEventListener('beforeinput', handler);
    return () => el.removeEventListener('beforeinput', handler);
  }, []);

  const isSession = tint === 'amber';
  const accent = isSession ? 'var(--warning)' : 'var(--success)';
  const dotColor = connected ? 'var(--success)' : 'var(--text-tertiary)';
  const inputBg = 'var(--bg-card)';
  const sendBg = isSession ? 'var(--warning)' : 'var(--bg-input)';
  const borderTint = isSession ? 'var(--border-strong)' : 'var(--border-strong)';

  return (
    // Keyboard lift: under `interactive-widget=overlays-content` the keyboard draws
    // OVER the page without shrinking it, so this bottom bar would sit behind the
    // keyboard. We translate ONLY the InputBar up by the `--kb` inset (px the
    // keyboard covers, published from index.html) so the field you type in clears
    // the keyboard. The TabBar/nav gets no transform → it stays pinned at the real
    // bottom, covered by the keyboard (the user's explicit ask). transform keeps the
    // bar in normal flow (no layout shift, no sink) — the device-safe version of the
    // lift. `--kb` is 0 when no keyboard is open, so this is a no-op then.
    <div style={{ borderTop: `1px solid ${borderTint}`, padding: keyboardOpen ? '8px 10px 2px' : '6px 10px', display: 'flex', alignItems: 'center', gap: 6, transform: keyboardOpen ? 'translateY(calc(-1 * var(--kb, 0px)))' : undefined, transition: 'transform 0.18s ease-out', willChange: 'transform' }}>
      {/* Connection dot */}
      <div style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: dotColor, flexShrink: 0 }} />

      {/* Terminal toggle — only on main bar */}
      {onToggleTerminal && (
        <button tabIndex={-1} onClick={onToggleTerminal} style={{
          width: 34, height: 34, borderRadius: 17, border: 'none', cursor: 'pointer', flexShrink: 0,
          backgroundColor: 'var(--bg-input)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>
          <div style={{
            width: 0, height: 0,
            borderLeft: '6px solid transparent', borderRight: '6px solid transparent',
            ...(terminalVisible
              ? { borderTop: `10px solid ${isProcessing ? accent : hasNew ? 'var(--text-secondary)' : 'var(--text-tertiary)'}` }
              : { borderBottom: `10px solid ${isProcessing ? accent : hasNew ? 'var(--text-secondary)' : 'var(--text-tertiary)'}` }),
          }} />
        </button>
      )}

      {/* Attach menu button — tap when pending = clear, otherwise open menu */}
      <motion.button tabIndex={-1} onClick={(pendingSketch || pendingFile) ? onClearPending : onAttach}
        whileTap={{ scale: 1.3 }}
        animate={isUploading ? { opacity: [0.35, 1, 0.35] } : {}}
        transition={isUploading ? { repeat: Infinity, duration: 0.75, ease: 'easeInOut' } : { type: 'spring', stiffness: 500, damping: 20 }}
        style={{
          width: 34, height: 34, borderRadius: 17, border: 'none', cursor: 'pointer', flexShrink: 0,
          backgroundColor: (pendingSketch || pendingFile) ? 'var(--success-bg)' : isUploading ? 'var(--success-bg)' : 'var(--bg-input)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>
        {isUploading
          ? <span style={{ color: 'var(--success)', fontSize: 16, lineHeight: '16px' }}>↑</span>
          : pendingSketch
            ? <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--success)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M17 3a2.85 2.85 0 114 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
            : pendingFile === 'image'
              ? <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--success)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>
              : pendingFile === 'file'
                ? <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--success)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/></svg>
                : <span style={{ color: 'var(--text-secondary)', fontSize: 22, lineHeight: '22px' }}>+</span>}
      </motion.button>

      {/* Text input — textarea with auto-grow, Enter=send, Shift+Enter=newline */}
      <textarea ref={ref} value={text}
        onChange={e => {
          const val = e.target.value;
          setText(val);
          const el = e.target;
          el.style.height = '36px';
          el.style.height = Math.min(el.scrollHeight, 120) + 'px';
        }}
        onKeyDown={e => {
          if (e.key === 'Shift') shiftHeld.current = true;
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); handleSend(); }
        }}
        onKeyUp={e => {
          if (e.key === 'Shift') shiftHeld.current = false;
        }}
        onCompositionEnd={e => {
          // Mobile IME: "send" button during composition fires compositionend with \n
          const val = (e.target as HTMLTextAreaElement).value;
          if (val.endsWith('\n')) {
            setText(val.slice(0, -1));
            setTimeout(() => handleSend(), 0);
          }
        }}
        placeholder={isSession ? "Message this session..." : "Message Claude Code..."}
        rows={1}
        enterKeyHint="send"
        autoComplete="off"
        style={{
          flex: 1, minHeight: 36, maxHeight: 120, resize: 'none',
          borderRadius: 18, border: isSession ? `1px solid ${borderTint}` : 'none', outline: 'none',
          padding: '8px 16px', fontSize: 16, lineHeight: '20px',
          fontFamily: '-apple-system, system-ui, sans-serif', backgroundColor: inputBg, color: 'var(--text-primary)',
          WebkitAppearance: 'none' as any,
        }}
      />

      {/* Send button — blur textarea first to commit any pending IME composition,
          then send on the next tick using the ref so we pick up the committed text. */}
      <button tabIndex={-1}
        onPointerDown={(e) => {
          e.preventDefault();
          const ta = ref.current;
          if (ta && document.activeElement === ta) ta.blur();
          requestAnimationFrame(() => {
            if (ta) ta.focus();
            handleSendRef.current();
          });
        }}
        style={{
          width: 36, height: 36, borderRadius: 18, border: 'none', flexShrink: 0,
          backgroundColor: canSend ? sendBg : inputBg, cursor: canSend ? 'pointer' : 'default',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' as any,
        }}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={canSend ? 'var(--text-primary)' : 'var(--text-tertiary)'} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg></button>
    </div>
  );
}

// ─── Session Cards (Canvas overlay) ───
const FIXED_SESSION_ID = 'a0a0a0a0-0e00-4000-a000-000000000002';
const VIEWED_KEY = 'morph-viewed-sessions';
const VIEWED_TS_KEY = 'morph-viewed-ts'; // Map<sessionId, lastViewedTimestamp>

function getViewed(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(VIEWED_KEY) || '[]')); } catch { return new Set(); }
}
function getViewedTs(): Record<string, number> {
  try { return JSON.parse(localStorage.getItem(VIEWED_TS_KEY) || '{}'); } catch { return {}; }
}
function markViewed(id: string) {
  const s = getViewed(); s.add(id); localStorage.setItem(VIEWED_KEY, JSON.stringify([...s]));
  const ts = getViewedTs(); ts[id] = Date.now(); localStorage.setItem(VIEWED_TS_KEY, JSON.stringify(ts));
}
function hasUnread(s: any): boolean {
  const ts = getViewedTs();
  const lastViewed = ts[s.id] || 0;
  // If never viewed → unread. If viewed but session updated after → unread.
  if (!lastViewed) return true;
  return (s.updatedAt || 0) > lastViewed;
}

// ─── Multi-environment session system ───
// Pin persistence (per-environment)
function getPinned(envId: string): Set<string> { try { return new Set(JSON.parse(localStorage.getItem(`morph-pinned-${envId}`) || '[]')); } catch { return new Set(); } }
function togglePin(envId: string, id: string) { const p = getPinned(envId); if (p.has(id)) p.delete(id); else p.add(id); localStorage.setItem(`morph-pinned-${envId}`, JSON.stringify([...p])); return p; }

// Environment config — stored in localStorage, add more via Config tab
type EnvConfig = { id: string; label: string; relayUrl: string; token?: string; maxSessions: number };
const DEFAULT_ENV: EnvConfig = { id: 'workspace', label: '/workspace', relayUrl: '', maxSessions: 4 };
function getEnvironments(): EnvConfig[] {
  try { const stored = JSON.parse(localStorage.getItem('morph-environments') || 'null'); return stored || [DEFAULT_ENV]; }
  catch { return [DEFAULT_ENV]; }
}
function saveEnvironments(envs: EnvConfig[]) { localStorage.setItem('morph-environments', JSON.stringify(envs)); }

const timeAgo = (ms: number) => {
  const diff = Date.now() - ms;
  if (diff < 60000) return 'now';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h`;
  return `${Math.floor(diff / 86400000)}d`;
};

// Module-level session list cache per environment (30 s TTL) — avoids redundant fetches on every mount
const envSessionsCache = new Map<string, { data: any; ts: number }>();
const STALE_TTL = 30_000;  // fresh — skip fetch entirely
const MAX_TTL = 300_000;   // stale-while-revalidate window (5 min)

// Global visibility-resume counter — bumped when app returns to foreground
let _visResumeCount = 0;
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') _visResumeCount++;
  });
}

// Kill confirmation modal — red warning style
function KillConfirmModal({ sessionLabel, onConfirm, onCancel }: { sessionLabel: string; onConfirm: () => void; onCancel: () => void }) {
  return createPortal(
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
        transition={{ duration: 0.18 }}
        onClick={onCancel}
        style={{ position: 'fixed', inset: 0, zIndex: 99999, display: 'flex', alignItems: 'flex-end', justifyContent: 'center', paddingBottom: 40, backgroundColor: 'var(--bg-overlay)', WebkitBackdropFilter: 'blur(8px)', backdropFilter: 'blur(8px)' }}
      >
        <motion.div
          initial={{ y: 30, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: 30, opacity: 0 }}
          transition={{ type: 'spring', damping: 28, stiffness: 350 }}
          onClick={(e) => e.stopPropagation()}
          style={{ width: 'calc(100% - 32px)', maxWidth: 320, display: 'flex', flexDirection: 'column', gap: 8 }}
        >
          <div style={{ backgroundColor: 'var(--bg-elevated)', borderRadius: 14, overflow: 'hidden' }}>
            <div style={{ padding: '18px 16px 14px', textAlign: 'center' }}>
              <div style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                Kill <span style={{ color: 'var(--text-primary)', fontFamily: 'Menlo, monospace', fontSize: 12 }}>{sessionLabel}</span> ?
              </div>
            </div>
            <div style={{ borderTop: '1px solid var(--border)' }}>
              <button onClick={onConfirm} style={{ width: '100%', padding: '16px 0', border: 'none', cursor: 'pointer', fontSize: 17, fontWeight: 600, color: 'var(--danger)', backgroundColor: 'transparent', fontFamily: 'inherit' }}>Kill Session</button>
            </div>
          </div>
          <button onClick={onCancel} style={{ width: '100%', padding: '16px 0', border: 'none', cursor: 'pointer', fontSize: 17, fontWeight: 600, color: 'var(--accent)', backgroundColor: 'var(--bg-elevated)', borderRadius: 14, fontFamily: 'inherit' }}>Cancel</button>
        </motion.div>
      </motion.div>
    </AnimatePresence>,
    document.body
  );
}

// Reusable environment group — renders session cards for one environment
function EnvironmentGroup({ env, onSelect, onNewSession, maxVisible, initialExpanded = true }: { env: EnvConfig; onSelect: (sessionId: string, display?: string, relayUrl?: string, relayToken?: string, project?: string, envId?: string) => void; onNewSession?: (envId: string, relayUrl?: string, relayToken?: string) => void; maxVisible?: number; initialExpanded?: boolean }) {
  const [sessions, setSessions] = useState<any[]>([]);
  const [viewed, setViewed] = useState<Set<string>>(getViewed);
  const [pinned, setPinned] = useState<Set<string>>(() => getPinned(env.id));
  const [expanded, setExpanded] = useState(initialExpanded);
  const [visKey, setVisKey] = useState(_visResumeCount);
  const [killTarget, setKillTarget] = useState<any>(null);
  const [newSessionConfirm, setNewSessionConfirm] = useState(false);
  const killedRef = useRef<Set<string>>(null);
  if (!killedRef.current) {
    try { killedRef.current = new Set(JSON.parse(localStorage.getItem('morph-killed') || '[]')); } catch { killedRef.current = new Set(); }
  }
  const limit = maxVisible ?? env.maxSessions;

  // Listen for visibility resume to trigger refetch
  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'visible') setVisKey(_visResumeCount); };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  useEffect(() => {
    if (!expanded) return; // skip fetch while collapsed — will run on first expand
    const base = env.relayUrl || '';
    const token = env.token || localStorage.getItem('morph-auth') || '';
    const cacheKey = `${env.id}:${env.relayUrl}:${limit}`;
    const applyRaw = (d: any) => {
      const all = d.sessions || [];
      const pins = getPinned(env.id);
      const killed = killedRef.current!;
      const filtered = all.filter((s: any) => s.id !== FIXED_SESSION_ID && !killed.has(s.id));
      const pinnedSessions = filtered.filter((s: any) => pins.has(s.id));
      const unpinned = filtered.filter((s: any) => !pins.has(s.id)).slice(0, limit - pinnedSessions.length);
      setSessions([...pinnedSessions, ...unpinned]);
    };
    const cached = envSessionsCache.get(cacheKey);
    const age = cached ? Date.now() - cached.ts : Infinity;
    // Fresh cache — use directly, no fetch
    if (cached && age < STALE_TTL) {
      applyRaw(cached.data);
      return;
    }
    // Stale cache — show immediately, then revalidate in background
    if (cached && age < MAX_TTL) {
      applyRaw(cached.data);
    }
    // Fetch (either revalidate or cold)
    fetch(`${base}/v2/claude/sessions?limit=${env.maxSessions || 30}`, { headers: { 'Authorization': `Bearer ${token}` } })
      .then(r => r.json())
      .then(d => {
        envSessionsCache.set(cacheKey, { data: d, ts: Date.now() });
        applyRaw(d);
      })
      .catch(() => {});  // on error, keep showing stale data
  }, [env.id, env.relayUrl, limit, expanded, visKey]);

  const dotColor = (s: any) => {
    if (hasUnread(s)) return 'var(--warning)';
    return 'var(--text-tertiary)';
  };
  const borderColor = (s: any) => {
    if (hasUnread(s)) return 'var(--border-strong)';
    return 'var(--bg-input)';
  };

  const handleSelect = (id: string) => {
    markViewed(id);
    setViewed(getViewed());
    const s = sessions.find(x => x.id === id);
    // Map session to its relay so socket.io events are routed correctly
    if (env.id !== 'workspace') registerSession(id, env.id);
    onSelect(id, s?.display, env.relayUrl, env.token, s?.project, env.id);
  };

  // Long-press to kill: 800ms hold → show kill modal. Suppresses tap-to-open after firing.
  const sessionLongPress = (s: any) => {
    let timer: any = null;
    let fired = false;
    const showKill = () => {
      fired = true;
      dbg(`[longpress] fired for ${(s.display || s.id).slice(0, 12)} env=${env.id}`);
      setKillTarget(s);
    };
    return {
      onTouchStart: () => { fired = false; timer = setTimeout(showKill, 800); },
      onTouchEnd: () => { clearTimeout(timer); },
      onTouchMove: () => { clearTimeout(timer); },
      onMouseDown: () => { fired = false; timer = setTimeout(showKill, 800); },
      onMouseUp: () => { clearTimeout(timer); },
      onMouseLeave: () => { clearTimeout(timer); },
      onContextMenu: (e: any) => e.preventDefault(),
      onClick: (e: any) => { if (fired) { e.stopPropagation(); fired = false; } else { handleSelect(s.id); } },
    };
  };

  const confirmKill = () => {
    if (!killTarget) return;
    const sid = killTarget.id;
    dbg(`[kill] confirmed ${(killTarget.display || sid).slice(0, 12)} env=${env.id}`);
    if (env.id !== 'workspace') registerSession(sid, env.id);
    stopSession(sid);
    // Add to killed blacklist — prevents zombie reappearance from heuristic session detection
    killedRef.current!.add(sid);
    try { localStorage.setItem('morph-killed', JSON.stringify([...killedRef.current!])); } catch {}
    // Optimistically remove from UI immediately
    setSessions(prev => prev.filter(s => s.id !== sid));
    const cacheKey = `${env.id}:${env.relayUrl}:${limit}`;
    envSessionsCache.delete(cacheKey);
    setKillTarget(null);
  };

  const unviewedCount = sessions.filter(s => !viewed.has(s.id)).length;

  return (
    <div style={{ marginBottom: 12, pointerEvents: 'none', userSelect: 'none', WebkitUserSelect: 'none', WebkitTouchCallout: 'none' }}>
      <div
        onClick={() => setExpanded(v => !v)}
        style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: expanded ? 6 : 0, cursor: 'pointer', pointerEvents: 'auto' }}
      >
        <span style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: env.id === 'workspace' ? 'var(--accent)' : 'var(--warning)', flexShrink: 0 }} />
        <span style={{ color: 'var(--text-secondary)', fontSize: 11, fontWeight: 600, textTransform: 'uppercase' as const, letterSpacing: 0.5 }}>
          {env.label} ({sessions.length})
        </span>
        {unviewedCount > 0 && <span style={{ fontSize: 9, color: 'var(--warning)' }}>{unviewedCount} new</span>}
        <span style={{ color: 'var(--text-secondary)', fontSize: 10 }}>{expanded ? '▾' : '▸'}</span>
        <span
          onClick={(e) => { e.stopPropagation(); setNewSessionConfirm(true); }}
          style={{ marginLeft: 'auto', color: 'var(--text-primary)', fontSize: 20, lineHeight: 1, padding: '6px 10px', margin: '-6px -10px', cursor: 'pointer', userSelect: 'none', pointerEvents: 'auto', WebkitTapHighlightColor: 'transparent' }}
        >+</span>
      </div>
      <AnimatePresence>
        {expanded && (
          <motion.div
            initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2 }}
            style={{ overflow: 'hidden', pointerEvents: 'auto' }}
          >
            {sessions.length === 0 && (
              <div style={{ color: 'var(--text-tertiary)', fontSize: 12, padding: '8px 4px' }}>No sessions</div>
            )}
            {sessions.map(s => (
              <motion.div
                key={s.id}
                whileTap={{ scale: 0.98 }}
                {...sessionLongPress(s)}
                style={{
                  display: 'flex', alignItems: 'center', gap: 8,
                  padding: '12px 10px', marginBottom: 4,
                  backgroundColor: 'var(--bg-elevated)',
                  borderRadius: 10, cursor: 'pointer',
                  border: `1px solid ${borderColor(s)}`,
                  userSelect: 'none', WebkitUserSelect: 'none', WebkitTouchCallout: 'none',
                }}
              >
                <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dotColor(s), flexShrink: 0 }} />
                {pinned.has(s.id) && <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#888" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d="M12 17v5M9 2h6l1 7h2l-1 4H7L6 9h2z"/></svg>}
                <div style={{ flex: 1, overflow: 'hidden', minWidth: 0 }}>
                  <div style={{ color: 'var(--text-primary)', fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const }}>
                    {s.display || s.id.slice(0, 8)}
                  </div>
                  {s.lastError && <div style={{ color: 'var(--danger)', fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const, marginTop: 2 }}>{s.lastError}</div>}
                </div>
                <span style={{ color: 'var(--text-tertiary)', fontSize: 11, flexShrink: 0 }}>{timeAgo(s.updatedAt)}</span>
                <span onClick={(e) => { e.stopPropagation(); setPinned(togglePin(env.id, s.id)); }} style={{ cursor: 'pointer', padding: '8px 10px', margin: '-8px -10px -8px 0', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill={pinned.has(s.id) ? 'var(--text-secondary)' : 'none'} stroke={pinned.has(s.id) ? 'var(--text-secondary)' : 'var(--text-tertiary)'} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z"/></svg>
                </span>
              </motion.div>
            ))}
          </motion.div>
        )}
      </AnimatePresence>
      {killTarget && <KillConfirmModal sessionLabel={(killTarget.display || killTarget.id).slice(0, 16)} onConfirm={confirmKill} onCancel={() => setKillTarget(null)} />}
      {newSessionConfirm && createPortal(
        <AnimatePresence>
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={() => setNewSessionConfirm(false)}
            style={{ position: 'fixed', inset: 0, zIndex: 99999, display: 'flex', alignItems: 'flex-end', justifyContent: 'center', paddingBottom: 40, backgroundColor: 'var(--bg-overlay)', WebkitBackdropFilter: 'blur(8px)', backdropFilter: 'blur(8px)' }}
          >
            <motion.div
              initial={{ y: 30, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: 30, opacity: 0 }}
              transition={{ type: 'spring', damping: 28, stiffness: 350 }}
              onClick={(e) => e.stopPropagation()}
              style={{ width: 'calc(100% - 32px)', maxWidth: 320, display: 'flex', flexDirection: 'column', gap: 8 }}
            >
              <div style={{ backgroundColor: 'var(--bg-elevated)', borderRadius: 14, overflow: 'hidden' }}>
                <div style={{ padding: '18px 16px 14px', textAlign: 'center' }}>
                  <div style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                    Create a new session?
                  </div>
                </div>
                <div style={{ borderTop: '1px solid var(--border)' }}>
                  <button onClick={() => { setNewSessionConfirm(false); onNewSession?.(env.id, env.relayUrl, env.token); }} style={{ width: '100%', padding: '16px 0', border: 'none', cursor: 'pointer', fontSize: 17, fontWeight: 600, color: 'var(--accent)', backgroundColor: 'transparent', fontFamily: 'inherit' }}>New Session</button>
                </div>
              </div>
              <button onClick={() => setNewSessionConfirm(false)} style={{ width: '100%', padding: '16px 0', border: 'none', cursor: 'pointer', fontSize: 17, fontWeight: 600, color: 'var(--text-secondary)', backgroundColor: 'var(--bg-elevated)', borderRadius: 14, fontFamily: 'inherit' }}>Cancel</button>
            </motion.div>
          </motion.div>
        </AnimatePresence>,
        document.body
      )}
    </div>
  );
}

// ─── Usage Bar Widget (top-right) ───
function UsageWidget() {
  const [usage, setUsage] = useState<{ session: { pct: number; resetsAt: string | null }; weekly: { pct: number; resetsAt: string | null } } | null>(() => {
    try { return JSON.parse(localStorage.getItem('morph-usage-cache') || 'null'); } catch { return null; }
  });
  const [countdown, setCountdown] = useState('');

  useEffect(() => {
    const token = localStorage.getItem('morph-auth') || '';
    const load = () => {
      fetch('/v2/claude/usage', { headers: { 'Authorization': `Bearer ${token}` } })
        .then(r => r.json())
        .then(d => { if (d.session) { setUsage(d); localStorage.setItem('morph-usage-cache', JSON.stringify(d)); } })
        .catch(() => {});
    };
    // Delay first load by 3s to avoid 429 on page reload, then every 5 min
    const t = setTimeout(load, 3000);
    const iv = setInterval(load, 300000);
    return () => { clearTimeout(t); clearInterval(iv); };
  }, []);

  useEffect(() => {
    if (!usage?.session?.resetsAt) return;
    const tick = () => {
      const diff = new Date(usage.session.resetsAt!).getTime() - Date.now();
      if (diff <= 0) { setCountdown('now'); return; }
      const h = Math.floor(diff / 3600000);
      const m = Math.floor((diff % 3600000) / 60000);
      setCountdown(h > 0 ? `${h}h${m}m` : `${m}m`);
    };
    tick();
    const iv = setInterval(tick, 30000);
    return () => clearInterval(iv);
  }, [usage?.session?.resetsAt]);

  if (!usage) return null;

  const barW = 56;
  const barH = 4;
  const barColor = 'var(--bar-fill)';
  const trackColor = 'var(--bar-track)';

  return (
    <div style={{ position: 'absolute', top: 68, right: 12, zIndex: 3, pointerEvents: 'auto' }}>
      <div style={{
        backgroundColor: 'var(--bg-elevated)', backdropFilter: 'blur(20px)', WebkitBackdropFilter: 'blur(20px)',
        borderRadius: 6, padding: '4px 8px', border: '1px solid var(--border)',
      }}>
        {/* Session bar (5h) */}
        <div style={{ marginBottom: 3 }}>
          <div style={{ width: barW, height: barH, borderRadius: 2, backgroundColor: trackColor, overflow: 'hidden' }}>
            <div style={{ width: `${Math.min(usage.session.pct, 100)}%`, height: '100%', borderRadius: 2, backgroundColor: barColor, transition: 'width 0.5s' }} />
          </div>
        </div>
        {/* Weekly bar (7d) */}
        <div>
          <div style={{ width: barW, height: barH, borderRadius: 2, backgroundColor: trackColor, overflow: 'hidden' }}>
            <div style={{ width: `${Math.min(usage.weekly.pct, 100)}%`, height: '100%', borderRadius: 2, backgroundColor: barColor, transition: 'width 0.5s' }} />
          </div>
        </div>
        {/* Reset countdown */}
        {countdown && <div style={{ fontSize: 7, color: 'var(--text-tertiary)', textAlign: 'center' as const, marginTop: 2 }}>{countdown}</div>}
      </div>
    </div>
  );
}

// Color palette for project groups — deterministic via hash
const PROJECT_COLORS = ['#636AFF', '#30d158', '#ff9f0a', '#bf5af2', '#ff6482'];
function projectColor(project: string): string {
  let hash = 0;
  for (let i = 0; i < project.length; i++) hash = ((hash << 5) - hash + project.charCodeAt(i)) | 0;
  return PROJECT_COLORS[Math.abs(hash) % PROJECT_COLORS.length];
}
function projectLabel(project: string): string {
  if (!project) return 'Unknown';
  const parts = project.replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || project;
}

// Strip residual DEC escape fragments from terminal text for display
function cleanTermText(s: string): string {
  // Strip ANSI escape sequences, control chars, and terminal noise
  let t = s
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')   // CSI sequences
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC sequences
    .replace(/\x1b[=><%()][^\x1b]*/g, '')     // Other ESC sequences
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '') // Control chars (keep \n \r \t)
    .replace(/\r\n?/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
  // Take last meaningful line (most recent terminal output)
  const lines = t.split('\n').filter(l => l.trim().length > 2);
  return lines.length > 0 ? lines[lines.length - 1].trim().slice(0, 80) : '';
}

// Pane badge: EXACT match against authoritative lock files (the named-session
// locks exposed by /v2/claude/named-sessions) — only the configured named panes
// get tagged. Previous fuzzy cwd/title matching tagged multiple sibling panes by
// mistake.
//
// Data flow: NamedSessionsContext loads /v2/claude/named-sessions, panes are
// matched by session_id (preferred, exact) or tty (fallback when lock has no
// session_id, e.g. helm). Colors + fonts use existing design tokens — no
// hardcoded hex (matches sibling ttys label style).
type NamedSessions = {
  nerve: { session_id: string | null; tty: string | null; pid: number | null } | null;
  helm: { session_id: string | null; tty: string | null; pid: number | null } | null;
};

function paneMatchesLock(p: any, lock: { session_id: string | null; tty: string | null; pid: number | null } | null | undefined): boolean {
  if (!p || !lock) return false;
  // 1. session_id — preferred (immune to wrapper PID / inner PTY churn).
  if (lock.session_id && p.sessionId && p.sessionId === lock.session_id) return true;
  // 2. claude PID — exact. The relay's pane._claudePid is the inner claude
  //    process PID (not the wrapper). helm.lock writes that same PID.
  //    Critical for Helm: helm.lock.tty is the claude-internal PTY (e.g.
  //    ttys011) which never matches the user-visible WezTerm pane tty
  //    (e.g. ttys002). PID matching bridges that mismatch.
  if (lock.pid && p._claudePid && Number(p._claudePid) === Number(lock.pid)) return true;
  // 3. tty — last-resort fallback when neither session_id nor pid available.
  if (lock.tty && p.tty && p.tty === lock.tty) return true;
  return false;
}

function getPaneBadge(p: any, named: NamedSessions | null): { label: string } | null {
  if (!p || !named) return null;
  if (paneMatchesLock(p, named.nerve)) return { label: 'Nerve' };
  if (paneMatchesLock(p, named.helm))  return { label: 'Helm' };
  return null;
}

// Spatial grid — mirrors WezTerm pane layout
function SpatialGrid({ layout, onSelect, namedSessions }: { layout: any; onSelect: (id: string, display?: string, textPreview?: string) => void; namedSessions: NamedSessions | null }) {
  if (!layout || !layout.windows || layout.windows.length === 0) return null;

  // Dedupe: each pane wires BOTH onClick and onPointerUp(touch) — on a tap they
  // can both fire, double-selecting / glitching navigation (the reported "click
  // bug"). Ignore a second tap within 500ms.
  const lastTap = React.useRef(0);
  const handlePaneTap = (p: any) => {
    const now = Date.now();
    if (now - lastTap.current < 500) return;
    lastTap.current = now;
    const selectId = p.tty ? `tty:${p.tty}` : null;
    const label = p.cwd?.split('/').pop() || p.tty || 'terminal';
    if (selectId) onSelect(selectId, label, p.axText || p.textPreview || undefined);
  };

  return (
    <div style={{ padding: '0 4px' }}>
      {layout.windows.map((win: any, wi: number) => {
        const aspect = win.bounds.h / win.bounds.w;
        return (
          <div key={win.id || wi} style={{
            position: 'relative', width: '100%', aspectRatio: `${1 / aspect}`,
            marginBottom: layout.windows.length > 1 ? 20 : 0,
            borderRadius: 10, overflow: 'hidden',
            backgroundColor: 'var(--bg-card)',
          }}>
           <div style={{ position: 'absolute', inset: 2 }}>
            {win.panes.map((p: any, pi: number) => {
              const isClaude = p.process === 'claude';
              const hasTTY = !!p.tty;
              return (
                <div
                  key={p.tty || pi}
                  role={hasTTY ? 'button' : undefined}
                  tabIndex={hasTTY ? 0 : undefined}
                  onClick={() => handlePaneTap(p)}
                  onPointerUp={(e) => { if (e.pointerType === 'touch') { e.preventDefault(); handlePaneTap(p); } }}
                  style={{
                    position: 'absolute',
                    left: `${p.x * 100}%`, top: `${p.y * 100}%`,
                    width: `${p.w * 100}%`, height: `${p.h * 100}%`,
                    boxSizing: 'border-box',
                    padding: 0,
                    // Opaque base so the (sometimes translucent) inner card can't
                    // bleed through to the canvas grid behind, and overlapping
                    // panes don't stack into a glitchy semi-transparent mush.
                    borderRadius: 6,
                    backgroundColor: 'var(--bg-card)',
                    touchAction: 'manipulation',
                    WebkitTapHighlightColor: 'transparent',
                    userSelect: 'none',
                    WebkitUserSelect: 'none',
                  } as React.CSSProperties}
                >
                  <div style={{
                    width: '100%', height: '100%',
                    borderRadius: 6,
                    backgroundColor: (isClaude && !p.idle) ? 'var(--accent-bg)' : 'var(--bg-card)',
                    border: `1px solid ${(isClaude && p.idle) ? 'var(--text-tertiary)' : isClaude ? 'var(--border)' : hasTTY ? 'var(--border-strong)' : 'var(--border)'}`,
                    cursor: hasTTY ? 'pointer' : 'default',
                    display: 'flex', flexDirection: 'column', alignItems: 'stretch', justifyContent: 'flex-start',
                    overflow: 'hidden', padding: '3px 5px',
                    pointerEvents: 'auto',
                  }}>
                    <span style={{
                      fontFamily: 'Menlo, monospace', fontSize: 9, fontWeight: 600,
                      color: (isClaude && p.idle) ? 'var(--accent)' : hasTTY ? 'var(--text-secondary)' : 'var(--text-tertiary)',
                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const,
                      pointerEvents: 'none',
                    }}>
                      {p.tty || (isClaude ? 'claude' : '')}
                    </span>
                    {(() => {
                      const badge = getPaneBadge(p, namedSessions);
                      if (!badge) return null;
                      return (
                        <span
                          data-testid={`pane-badge-${badge.label}`}
                          style={{
                            position: 'absolute', bottom: 3, right: 4,
                            // Match sibling ttys label tokens: same family/size/weight,
                            // muted color via design var (no hardcoded hex).
                            fontFamily: 'Menlo, monospace', fontSize: 9, fontWeight: 600,
                            color: 'var(--text-tertiary)',
                            pointerEvents: 'none',
                          }}
                        >
                          {badge.label}
                        </span>
                      );
                    })()}
                  </div>
                </div>
              );
            })}
           </div>
          </div>
        );
      })}
    </div>
  );
}

// Canvas overlay — auto-groups sessions by project
function SessionCards({ onSelect, onNewSession }: { onSelect: (sessionId: string, display?: string, relayUrl?: string, relayToken?: string, project?: string, envId?: string, textPreview?: string) => void; onNewSession?: (envId: string, relayUrl?: string, relayToken?: string) => void }) {
  const [groups, setGroups] = useState<{ project: string; sessions: any[] }[]>([]);
  const [viewed, setViewed] = useState<Set<string>>(getViewed);
  const [pinned, setPinned] = useState<Set<string>>(() => getPinned('workspace'));
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [visKey, setVisKey] = useState(_visResumeCount);
  const [killTarget, setKillTarget] = useState<any>(null);
  const [newSessionProject, setNewSessionProject] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'grid' | 'list'>(() => (localStorage.getItem('morph-session-view') as any) || 'grid');
  const [layout, setLayout] = useState<any>(null);
  const [namedSessions, setNamedSessions] = useState<NamedSessions | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null); // the Canvas session-list scroller
  const killedRef = useRef<Set<string>>(null);
  if (!killedRef.current) {
    try { killedRef.current = new Set(JSON.parse(localStorage.getItem('morph-killed') || '[]')); } catch { killedRef.current = new Set(); }
  }

  // Listen for visibility resume
  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'visible') setVisKey(_visResumeCount); };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  // Spatial layout — initial fetch + live socket push (replaces 30s polling)
  useEffect(() => {
    const token = localStorage.getItem('morph-auth') || '';
    fetch('/v2/claude/layout', { headers: { 'Authorization': `Bearer ${token}` } })
      .then(r => r.json())
      .then(d => { if (d.windows && d.windows.length > 0) setLayout(d); })
      .catch(() => {});
    const unsub = onLayoutUpdate((d: any) => { if (d.windows && d.windows.length > 0) setLayout(d); });
    return unsub;
  }, [visKey]);

  // 2026-05-27: named-session lock files (Nerve / Helm) — exact-match badging.
  // Refetched on layout change + visKey (PWA resume) so a re-launched Nerve
  // session's new session_id is picked up.
  useEffect(() => {
    const token = localStorage.getItem('morph-auth') || '';
    fetch('/v2/claude/named-sessions', { headers: { 'Authorization': `Bearer ${token}` } })
      .then(r => r.json())
      .then((d: NamedSessions) => setNamedSessions(d))
      .catch(() => {});
  }, [visKey, layout]);

  // Fetch all sessions and group by project
  useEffect(() => {
    const token = localStorage.getItem('morph-auth') || '';
    const cacheKey = 'all-sessions';

    const apply = (d: any) => {
      const all: any[] = d.sessions || [];
      const killed = killedRef.current!;
      const filtered = all.filter((s: any) => s.id !== FIXED_SESSION_ID && !killed.has(s.id));

      // Group by project
      const map = new Map<string, any[]>();
      for (const s of filtered) {
        const proj = s.project || 'unknown';
        if (!map.has(proj)) map.set(proj, []);
        map.get(proj)!.push(s);
      }

      // Sort sessions within each group by updatedAt desc
      const grouped: { project: string; sessions: any[] }[] = [];
      for (const [proj, sess] of map) {
        sess.sort((a: any, b: any) => b.updatedAt - a.updatedAt);
        grouped.push({ project: proj, sessions: sess });
      }
      // Sort groups by most recent session first
      grouped.sort((a, b) => {
        const aMax = a.sessions[0]?.updatedAt || 0;
        const bMax = b.sessions[0]?.updatedAt || 0;
        return bMax - aMax;
      });
      setGroups(grouped);
    };

    const cached = envSessionsCache.get(cacheKey);
    const age = cached ? Date.now() - cached.ts : Infinity;
    if (cached && age < STALE_TTL) { apply(cached.data); return; }
    if (cached && age < MAX_TTL) { apply(cached.data); }

    fetch(`/v2/claude/sessions?limit=50`, { headers: { 'Authorization': `Bearer ${token}` } })
      .then(r => r.json())
      .then(d => {
        envSessionsCache.set(cacheKey, { data: d, ts: Date.now() });
        apply(d);
      })
      .catch(() => {});
  }, [visKey]);

  const isExpanded = (proj: string, idx: number) => expanded[proj] !== undefined ? expanded[proj] : idx < 3;
  const toggleExpanded = (proj: string) => setExpanded(prev => ({ ...prev, [proj]: !(prev[proj] !== undefined ? prev[proj] : true) }));

  const dotColor = (s: any) => hasUnread(s) ? 'var(--warning)' : 'var(--text-tertiary)';
  const borderColor = (s: any) => hasUnread(s) ? 'var(--border-strong)' : 'var(--bg-input)';

  const handleSelect = (id: string) => {
    markViewed(id);
    setViewed(getViewed());
    // Find which group this session belongs to
    let session: any = null;
    for (const g of groups) {
      session = g.sessions.find(x => x.id === id);
      if (session) break;
    }
    onSelect(id, session?.display, undefined, undefined, session?.project, 'workspace');
  };

  const sessionLongPress = (s: any) => {
    let timer: any = null;
    let fired = false;
    const showKill = () => {
      fired = true;
      dbg(`[longpress] fired for ${(s.display || s.id).slice(0, 12)}`);
      setKillTarget(s);
    };
    return {
      onTouchStart: () => { fired = false; timer = setTimeout(showKill, 800); },
      onTouchEnd: () => { clearTimeout(timer); },
      onTouchMove: () => { clearTimeout(timer); },
      onMouseDown: () => { fired = false; timer = setTimeout(showKill, 800); },
      onMouseUp: () => { clearTimeout(timer); },
      onMouseLeave: () => { clearTimeout(timer); },
      onContextMenu: (e: any) => e.preventDefault(),
      onClick: (e: any) => { if (fired) { e.stopPropagation(); fired = false; } else { handleSelect(s.id); } },
    };
  };

  const confirmKill = () => {
    if (!killTarget) return;
    const sid = killTarget.id;
    dbg(`[kill] confirmed ${(killTarget.display || sid).slice(0, 12)}`);
    stopSession(sid);
    killedRef.current!.add(sid);
    try { localStorage.setItem('morph-killed', JSON.stringify([...killedRef.current!])); } catch {}
    setGroups(prev => prev.map(g => ({ ...g, sessions: g.sessions.filter(s => s.id !== sid) })).filter(g => g.sessions.length > 0));
    envSessionsCache.delete('all-sessions');
    setKillTarget(null);
  };

  const toggleViewMode = () => {
    const next = viewMode === 'grid' ? 'list' : 'grid';
    setViewMode(next);
    localStorage.setItem('morph-session-view', next);
  };

  const handleGridSelect = (ttyId: string, display?: string, textPreview?: string) => {
    markViewed(ttyId);
    // Panel: pure TTY, no session/env/relay fields
    onSelect(ttyId, display, undefined, undefined, undefined, 'workspace', textPreview);
  };

  // Gemini jump-to-bottom pill for the Canvas session list (the user's default
  // view). Re-checks on content/view changes so it hides once at the bottom.
  const { atBottom, onScroll, scrollToBottom } = useAtBottom(scrollRef, [groups, viewMode, layout, expanded]);

  return (
    <>
    <div ref={scrollRef} onScroll={onScroll} style={{ position: 'absolute', top: 128, left: 0, right: 0, bottom: 0, zIndex: 2, padding: '0 8px', overflowY: 'auto', WebkitOverflowScrolling: 'touch' } as React.CSSProperties}>
      {/* Grid/List toggle */}
      {layout && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', marginBottom: 8, gap: 6 }}>
          <span style={{ fontSize: 10, color: 'var(--text-tertiary)', fontFamily: 'Menlo, monospace' }}>
            {viewMode === 'grid' ? 'GRID' : 'LIST'}
          </span>
          <div
            onClick={toggleViewMode}
            style={{
              width: 32, height: 18, borderRadius: 9, cursor: 'pointer', position: 'relative',
              backgroundColor: viewMode === 'grid' ? 'var(--accent)' : 'var(--bg-hover)', transition: 'background-color 0.2s',
            }}
          >
            <div style={{
              position: 'absolute', top: 2, left: viewMode === 'grid' ? 16 : 2, width: 14, height: 14,
              borderRadius: 7, backgroundColor: '#fff', transition: 'left 0.2s',
              boxShadow: '0 1px 2px rgba(0,0,0,0.2)',
            }} />
          </div>
        </div>
      )}
      {/* Spatial grid view */}
      {viewMode === 'grid' && layout && (
        <SpatialGrid layout={layout} onSelect={handleGridSelect} namedSessions={namedSessions} />
      )}
      {/* List view — render layout panes as horizontal rows */}
      {viewMode === 'list' && layout && layout.windows && layout.windows.map((win: any, wi: number) => (
        <div key={win.id || wi} style={{ marginBottom: 8 }}>
          {layout.windows.length > 1 && (
            <div style={{ fontSize: 10, color: 'var(--text-tertiary)', fontFamily: 'Menlo, monospace', marginBottom: 4 }}>
              Window {wi + 1}
            </div>
          )}
          {win.panes.map((p: any, pi: number) => {
            const isClaude = p.process === 'claude';
            const hasTTY = !!p.tty;
            const cleaned = p.textPreview ? cleanTermText(p.textPreview) : '';
            return (
              <div
                key={p.tty || pi}
                role={hasTTY ? 'button' : undefined}
                onClick={() => {
                  const selectId = p.tty ? `tty:${p.tty}` : null;
                  const label = p.cwd?.split('/').pop() || p.tty || 'terminal';
                  if (selectId) handleGridSelect(selectId, label, p.axText || p.textPreview || undefined);
                }}
                style={{
                  marginBottom: 4,
                  touchAction: 'manipulation',
                  WebkitTapHighlightColor: 'transparent',
                  userSelect: 'none', WebkitUserSelect: 'none',
                } as React.CSSProperties}
              >
                <div style={{
                  display: 'flex', alignItems: 'center', gap: 8,
                  padding: '0 10px', height: 48,
                  backgroundColor: (isClaude && !p.idle) ? 'var(--accent-bg)' : 'var(--bg-elevated)',
                  borderRadius: 10, cursor: hasTTY ? 'pointer' : 'default',
                  border: `1px solid ${(isClaude && p.idle) ? 'var(--text-tertiary)' : isClaude ? 'var(--border)' : hasTTY ? 'var(--border-strong)' : 'var(--border)'}`,
                  pointerEvents: 'auto',
                }}>
                  <div style={{
                    width: 6, height: 6, borderRadius: 3, flexShrink: 0,
                    backgroundColor: (isClaude && p.idle) ? 'var(--accent)' : hasTTY ? 'var(--text-tertiary)' : 'var(--border)',
                  }} />
                  <div style={{ flex: 1, overflow: 'hidden', minWidth: 0 }}>
                    <div style={{
                      fontFamily: 'Menlo, monospace', fontSize: 12, fontWeight: 600,
                      color: (isClaude && p.idle) ? 'var(--accent)' : 'var(--text-primary)',
                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const,
                    }}>
                      {p.title || p.cwd?.split('/').pop() || p.tty || 'terminal'}
                    </div>
                    {cleaned && (
                      <div style={{
                        fontFamily: 'Menlo, monospace', fontSize: 10, lineHeight: '14px',
                        color: 'var(--text-secondary)', opacity: 0.6,
                        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const,
                        marginTop: 2,
                      }}>
                        {cleaned}
                      </div>
                    )}
                  </div>
                  {(() => {
                    const badge = getPaneBadge(p, namedSessions);
                    if (!badge) return null;
                    return (
                      <span data-testid={`pane-badge-list-${badge.label}`} style={{
                        fontFamily: 'Menlo, monospace', fontSize: 9, fontWeight: 600,
                        color: 'var(--text-tertiary)',
                        flexShrink: 0, marginRight: 6,
                      }}>{badge.label}</span>
                    );
                  })()}
                  <span style={{
                    fontFamily: 'Menlo, monospace', fontSize: 9, color: 'var(--text-tertiary)', flexShrink: 0,
                  }}>
                    {p.tty || ''}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      ))}
      {killTarget && <KillConfirmModal sessionLabel={(killTarget.display || killTarget.id).slice(0, 16)} onConfirm={confirmKill} onCancel={() => setKillTarget(null)} />}
      {newSessionProject !== null && createPortal(
        <AnimatePresence>
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={() => setNewSessionProject(null)}
            style={{ position: 'fixed', inset: 0, zIndex: 99999, display: 'flex', alignItems: 'flex-end', justifyContent: 'center', paddingBottom: 40, backgroundColor: 'var(--bg-overlay)', WebkitBackdropFilter: 'blur(8px)', backdropFilter: 'blur(8px)' }}
          >
            <motion.div
              initial={{ y: 30, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: 30, opacity: 0 }}
              transition={{ type: 'spring', damping: 28, stiffness: 350 }}
              onClick={(e) => e.stopPropagation()}
              style={{ width: 'calc(100% - 32px)', maxWidth: 320, display: 'flex', flexDirection: 'column', gap: 8 }}
            >
              <div style={{ backgroundColor: 'var(--bg-elevated)', borderRadius: 14, overflow: 'hidden' }}>
                <div style={{ padding: '18px 16px 14px', textAlign: 'center' }}>
                  <div style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                    Create a new session?
                  </div>
                </div>
                <div style={{ borderTop: '1px solid var(--border)' }}>
                  <button onClick={() => { setNewSessionProject(null); onNewSession?.('workspace', undefined, undefined); }} style={{ width: '100%', padding: '16px 0', border: 'none', cursor: 'pointer', fontSize: 17, fontWeight: 600, color: 'var(--accent)', backgroundColor: 'transparent', fontFamily: 'inherit' }}>New Session</button>
                </div>
              </div>
              <button onClick={() => setNewSessionProject(null)} style={{ width: '100%', padding: '16px 0', border: 'none', cursor: 'pointer', fontSize: 17, fontWeight: 600, color: 'var(--text-secondary)', backgroundColor: 'var(--bg-elevated)', borderRadius: 14, fontFamily: 'inherit' }}>Cancel</button>
            </motion.div>
          </motion.div>
        </AnimatePresence>,
        document.body
      )}
    </div>
      {/* Jump-to-bottom pill — floats over the Canvas list (its zIndex:2 parent). */}
      <JumpToBottomPill visible={!atBottom} onClick={scrollToBottom} />
    </>
  );
}

// ─── Toggle Switch ───
function Toggle({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return (
    <div onClick={() => onChange(!value)} style={{
      width: 44, height: 26, borderRadius: 13, cursor: 'pointer', position: 'relative',
      backgroundColor: value ? 'var(--accent)' : 'var(--bg-hover)', transition: 'background-color 0.2s',
      flexShrink: 0,
    }}>
      <div style={{
        position: 'absolute', top: 2, left: value ? 20 : 2, width: 22, height: 22,
        borderRadius: 11, backgroundColor: '#fff', transition: 'left 0.2s',
        boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
      }} />
    </div>
  );
}

// ─── Config Tab ───
// Preset app-icon options — the project's already-shipped icon/logo assets in
// web/public/. Additive: these feed the SAME POST /v2/icon mechanism the upload
// button uses (fetch asset → base64 → /v2/icon resizes via sips + rewrites
// manifest/apple-touch links). Only md5-distinct PNGs are listed (the `.png` and
// `-v4.png` pairs are byte-identical; the SVG is skipped — sips can't resize it).
// `match` = filename stems that mean "this preset is the current icon" (the
// relay versions the live file as icon-512-v<ts>.png, so we match by stem).
const ICON_PRESETS: { src: string; label: string; match: string[] }[] = [
  { src: '/icon-512-v4.png',        label: 'Terminal',     match: ['icon-512', 'icon-src'] },
  { src: '/icon-192-v4.png',        label: 'Terminal·sm',  match: ['icon-192'] },
  { src: '/apple-touch-icon-v4.png', label: 'Apple-touch', match: ['apple-touch-icon'] },
  { src: '/apple-icon-v3.png',      label: 'Blackletter',  match: ['apple-icon'] },
  { src: '/favicon-v4.png',         label: 'Favicon',      match: ['favicon'] },
  { src: '/leaves.png',             label: 'Leaves',       match: ['leaves'] },
];

function ConfigTab({ connState }: { connState: string }) {
  const relayUrl = () => localStorage.getItem('morph-relay-url') || '';
  const token = () => localStorage.getItem('morph-auth') || '';
  const headers = () => ({ 'Authorization': `Bearer ${token()}` });
  const [theme, setTheme] = useState<Theme>(getTheme);

  const [usage, setUsage] = useState<{ messagesToday: string; totalSessions: string; uptime: string }>({ messagesToday: '—', totalSessions: '—', uptime: '—' });
  const [sessions, setSessions] = useState<any[]>([]);
  const [debugEnabled, setDebugEnabled] = useState(() => localStorage.getItem('morph-debug-enabled') === 'true');
  const [debugLogs, setDebugLogs] = useState<string[]>([]);
  const [pushStatus, setPushStatus] = useState<'Enabled' | 'Disabled' | 'Not supported'>(() => {
    if (!('Notification' in window) || !('serviceWorker' in navigator)) return 'Not supported';
    return localStorage.getItem('morph-push-enabled') === 'true' ? 'Enabled' : 'Disabled';
  });
  const [pushError, setPushError] = useState('');
  const [wsState, setWsState] = useState('—');

  // Icon picker
  const [iconSrc, setIconSrc] = useState('/icon-512-v4.png');
  const [iconUploading, setIconUploading] = useState(false);
  const [iconApplying, setIconApplying] = useState<string | null>(null); // preset src being applied
  const [iconNote, setIconNote] = useState<string>(''); // honest post-apply status (never fakes success)
  // Last preset the user picked — for accurate highlight. The relay always names
  // its output icon-512-<ts>.png regardless of source, so the current iconSrc
  // can't tell us WHICH preset is active; remember the choice locally instead.
  const [selectedPreset, setSelectedPreset] = useState<string | null>(() => localStorage.getItem('morph-icon-preset'));
  // Minimal-by-default App Icon (user 2026-05-31): the default view shows ONLY
  // the current icon + a "Change Icon" button + the hint — NEVER an inline preset
  // gallery. Tapping "Change Icon" opens the chooser below, which holds the custom
  // file upload + the full preset gallery. Every preset + applyIconPreset / upload
  // / preview / highlight are unchanged; they're just not flattened into the
  // default view anymore.
  const [iconChooserOpen, setIconChooserOpen] = useState(false);
  const iconInputRef = useRef<HTMLInputElement>(null);

  // Chunked ArrayBuffer→base64 (a 266KB icon would overflow the spread form).
  const bufToBase64 = (buf: ArrayBuffer): string => {
    const bytes = new Uint8Array(buf);
    let bin = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)));
    }
    return btoa(bin);
  };

  // CLOSE THE LOOP on the LIVE page (the missing piece — the relay already
  // rewrites the files on disk, but the running tab's <link> tags were never
  // touched, so nothing visibly changed = felt fake). Given the relay's `version`,
  // point the live favicon + apple-touch-icon <link>s at the freshly-generated,
  // matching-version files (creating the tags if absent). Cache-bust with the
  // version so the browser actually re-fetches. Returns the hrefs it set so the
  // caller can log/telemeter real evidence.
  const updateLiveIconLinks = (version: string): { favicon: string; appleTouch: string } => {
    const favicon = `/favicon-${version}.png`;
    const appleTouch = `/apple-touch-icon-${version}.png`;
    const setLink = (rel: string, href: string) => {
      let el = document.querySelector(`link[rel="${rel}"]`) as HTMLLinkElement | null;
      if (!el) { el = document.createElement('link'); el.rel = rel; document.head.appendChild(el); }
      el.href = href;
      return el.href;
    };
    setLink('icon', favicon);
    setLink('apple-touch-icon', appleTouch);
    return { favicon, appleTouch };
  };

  // Apply a preset by feeding its bytes through the EXISTING POST /v2/icon path
  // (same as upload). The relay resizes + rewrites manifest/index/apple-touch
  // FILES on disk; we then update the LIVE <link> tags so the change is real and
  // visible now (not just on a future reload), persist the choice, and — honestly
  // — tell the user the already-installed iOS home-screen icon needs a PWA re-add
  // (platform limit; we do NOT pretend that changed).
  const applyIconPreset = async (src: string) => {
    setIconApplying(src);
    setIconNote('');
    try {
      const assetRes = await fetch(src);
      if (!assetRes.ok) throw new Error(`asset ${assetRes.status}`);
      const buf = await assetRes.arrayBuffer();
      const base64 = bufToBase64(buf);
      const res = await fetch(`${relayUrl()}/v2/icon`, {
        method: 'POST',
        headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ base64, mime: 'image/png' }),
      });
      const data = await res.json();
      if (data.ok && data.src && data.version) {
        setIconSrc(data.src + '?t=' + Date.now());
        setSelectedPreset(src);
        localStorage.setItem('morph-icon-preset', src);
        const links = updateLiveIconLinks(data.version);
        const standalone = (window.navigator as any).standalone === true;
        // Device-observable proof the icon truly changed (read via client-events).
        clientLog('icon_applied', { src, version: data.version, favicon: links.favicon, appleTouch: links.appleTouch, standalone });
        // Honest status — favicon/tab icon updated live; iOS home icon can't be
        // changed for an already-installed PWA.
        setIconNote(standalone
          ? '✓ Icon updated. The Home Screen icon of the installed app can’t change live — re-add to Home Screen to update it.'
          : '✓ Icon updated (tab/favicon now; re-add to Home Screen for an installed PWA).');
      } else {
        setIconNote(`✗ Icon change failed${data?.error ? ': ' + data.error : ''}.`);
      }
    } catch (e: any) { setIconNote(`✗ Icon change failed: ${e?.message || 'network'}.`); }
    setIconApplying(null);
  };

  const handleIconUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setIconUploading(true);
    setIconNote('');
    try {
      const buf = await file.arrayBuffer();
      const base64 = bufToBase64(buf); // chunked — large uploads would overflow the spread form
      const res = await fetch(`${relayUrl()}/v2/icon`, {
        method: 'POST',
        headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ base64, mime: file.type }),
      });
      const data = await res.json();
      if (data.ok && data.src && data.version) {
        setIconSrc(data.src + '?t=' + Date.now());
        setSelectedPreset(null); // a custom upload isn't one of the presets
        localStorage.removeItem('morph-icon-preset');
        const links = updateLiveIconLinks(data.version);
        const standalone = (window.navigator as any).standalone === true;
        clientLog('icon_applied', { src: 'upload', version: data.version, favicon: links.favicon, appleTouch: links.appleTouch, standalone });
        setIconNote(standalone
          ? '✓ Icon updated. The Home Screen icon of the installed app can’t change live — re-add to Home Screen to update it.'
          : '✓ Icon updated (tab/favicon now; re-add to Home Screen for an installed PWA).');
      } else {
        setIconNote(`✗ Icon change failed${data?.error ? ': ' + data.error : ''}.`);
      }
    } catch (e: any) { setIconNote(`✗ Icon change failed: ${e?.message || 'network'}.`); }
    setIconUploading(false);
    if (iconInputRef.current) iconInputRef.current.value = '';
  };

  useEffect(() => {
    fetch(`${relayUrl()}/v2/usage`, { headers: headers() })
      .then(r => r.json())
      .then(d => setUsage({
        messagesToday: String(d.messagesToday ?? '—'),
        totalSessions: String(d.totalSessions ?? '—'),
        uptime: d.uptime ?? '—',
      }))
      .catch(() => {});

    // Fetch current icon
    fetch(`${relayUrl()}/v2/icon`, { headers: headers() })
      .then(r => r.json())
      .then(d => { if (d.src) setIconSrc(d.src + '?t=' + Date.now()); })
      .catch(() => {});

    fetchSessions()
      .then(s => setSessions(s))
      .catch(() => {});

    setWsState(getState() || connState);

    if (debugEnabled) {
      fetch(`${relayUrl()}/v2/debug/logs`, { headers: headers() })
        .then(r => r.json())
        .then(d => setDebugLogs(d.lines || []))
        .catch(() => {});
    }

    // Pre-register service worker so it's ready when user toggles push
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  }, []);

  const handleDebugToggle = (v: boolean) => {
    setDebugEnabled(v);
    localStorage.setItem('morph-debug-enabled', String(v));
    if (v) {
      fetch(`${relayUrl()}/v2/debug/logs`, { headers: headers() })
        .then(r => r.json())
        .then(d => setDebugLogs(d.lines || []))
        .catch(() => {});
    }
  };

  const handleClearLogs = () => {
    setDebugLogs([]);
    fetch(`${relayUrl()}/v2/debug/clear`, { method: 'POST', headers: headers() }).catch(() => {});
  };

  // base64url → Uint8Array (Safari requires proper padding)
  const urlBase64ToUint8Array = (base64String: string) => {
    const padding = '='.repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const arr = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
    return arr;
  };

  const handlePushToggle = async (v: boolean) => {
    if (!('Notification' in window) || !('serviceWorker' in navigator)) return;
    setPushError('');
    const base = relayUrl();
    const auth = token();
    if (v) {
      try {
        // 1. Permission — check existing first, only prompt if 'default'
        let perm = Notification.permission;
        if (perm === 'default') {
          perm = await Notification.requestPermission();
        }
        if (perm === 'denied') { setPushError('Permission denied — enable in Settings'); setPushStatus('Disabled'); return; }
        if (perm !== 'granted') { setPushError('Permission not granted'); setPushStatus('Disabled'); return; }

        // 2. Service worker — use existing or register
        const reg = await navigator.serviceWorker.ready;

        // 3. Push subscription — reuse existing or create new
        let sub = await reg.pushManager.getSubscription();
        if (!sub) {
          const vapidRes = await fetch(`${base}/v2/push/vapid-public`, { headers: { 'Authorization': `Bearer ${auth}` } });
          if (!vapidRes.ok) throw new Error(`VAPID fetch failed: ${vapidRes.status}`);
          const { publicKey } = await vapidRes.json();
          if (!publicKey) throw new Error('Server returned no VAPID key');
          sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(publicKey),
          });
        }

        // 4. Register with relay
        const regRes = await fetch(`${base}/v2/push/subscribe`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${auth}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ subscription: sub.toJSON() }),
        });
        if (!regRes.ok) throw new Error(`Relay register failed: ${regRes.status}`);

        localStorage.setItem('morph-push-enabled', 'true');
        setPushStatus('Enabled');
      } catch (e: any) {
        console.error('[push] subscribe failed:', e);
        setPushError(e?.message || 'Subscribe failed');
        setPushStatus('Disabled');
      }
    } else {
      try {
        const reg = await navigator.serviceWorker.getRegistration();
        const sub = await reg?.pushManager?.getSubscription();
        if (sub) {
          await fetch(`${base}/v2/push/unsubscribe`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${auth}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpoint: sub.endpoint }),
          }).catch(() => {});
          await sub.unsubscribe();
        }
      } catch {}
      localStorage.setItem('morph-push-enabled', 'false');
      setPushStatus('Disabled');
    }
  };

  const handlePushTest = () => {
    setPushError('');
    fetch(`${relayUrl()}/v2/push/test`, { method: 'POST', headers: headers() })
      .then(r => r.json())
      .then(d => { if (d.sent === 0) setPushError('No subscriptions on server'); })
      .catch(e => setPushError(`Test failed: ${e.message}`));
  };

  const sessionAge = (s: any) => {
    if (!s.created && !s.ts) return '';
    const ms = Date.now() - new Date(s.created || s.ts).getTime();
    if (ms < 60000) return 'just now';
    if (ms < 3600000) return `${Math.floor(ms / 60000)}m ago`;
    if (ms < 86400000) return `${Math.floor(ms / 3600000)}h ago`;
    return `${Math.floor(ms / 86400000)}d ago`;
  };

  return (
    <div style={{ flex: 1, overflowY: 'scroll', padding: 16, paddingTop: 56, minHeight: 0, WebkitOverflowScrolling: 'touch' as any }}>

      <Section title="Appearance">
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {(['dark', 'light', 'sunny', 'brutalist', 'onyx', 'clay', 'terminal', 'noir', 'stone', 'rust'] as Theme[]).map(t => (
            <button key={t} onClick={() => { setTheme(t); setThemeGlobal(t); }} style={{
              flex: '1 0 auto', minWidth: 60, padding: '10px 0', border: theme === t ? '2px solid var(--accent)' : '2px solid transparent',
              borderRadius: 10, cursor: 'pointer', fontSize: 12, fontWeight: theme === t ? 700 : 400,
              backgroundColor: theme === t ? 'var(--accent-bg)' : 'var(--bg-input)',
              color: theme === t ? 'var(--accent)' : 'var(--text-secondary)',
              textTransform: 'capitalize', transition: 'all 0.2s',
            }}>{{ dark: '● dark', light: '○ light', sunny: '☀ sunny', brutalist: '■ brutal', onyx: '◉ onyx', clay: '◎ clay', terminal: '> term', noir: '◑ noir', stone: '◻ stone', rust: '⚙ rust' }[t]}</button>
          ))}
        </div>
      </Section>

      <Section title="App Icon">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <img
            src={iconSrc}
            alt="App Icon"
            style={{ width: 60, height: 60, borderRadius: 14, border: '1px solid var(--border)' }}
          />
          <div style={{ flex: 1 }}>
            {/* Default view = JUST this button (no inline preset gallery). Tapping
                it opens the chooser below — upload + presets live there. */}
            <button
              data-testid="change-icon-btn"
              aria-expanded={iconChooserOpen}
              onClick={() => setIconChooserOpen(v => !v)}
              disabled={iconUploading}
              style={{
                padding: '8px 16px', borderRadius: 8, border: 'none', cursor: 'pointer', fontFamily: 'inherit',
                backgroundColor: 'var(--accent-bg)', color: 'var(--accent)', fontSize: 13, fontWeight: 600,
                opacity: iconUploading ? 0.5 : 1,
              }}
            >
              {iconUploading ? 'Uploading...' : (iconChooserOpen ? 'Done' : 'Change Icon')}
            </button>
            <input
              ref={iconInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              style={{ display: 'none' }}
              onChange={handleIconUpload}
            />
            <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 4 }}>
              PNG/JPEG. Re-add PWA to update home screen.
            </div>
          </div>
        </div>
        {/* Icon chooser — revealed ONLY after tapping "Change Icon" (user 2026-05-31:
            the default App Icon view must NOT inline the preset gallery). Holds the
            custom-file upload + the FULL preset gallery. Tapping a preset applies it
            via the SAME POST /v2/icon path as the upload (applyIconPreset unchanged);
            the selection highlight (aria-pressed) is preserved. */}
        {iconChooserOpen && (
          <div data-testid="icon-chooser" style={{ marginTop: 14 }}>
            <button
              data-testid="icon-upload-btn"
              onClick={() => iconInputRef.current?.click()}
              disabled={iconUploading}
              style={{
                padding: '8px 16px', borderRadius: 8, cursor: 'pointer', fontFamily: 'inherit',
                background: 'none', border: '1px solid var(--border)', color: 'var(--text-secondary)',
                fontSize: 13, fontWeight: 600, opacity: iconUploading ? 0.5 : 1,
              }}
            >
              {iconUploading ? 'Uploading…' : 'Upload from device'}
            </button>
            <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 14, marginBottom: 6 }}>Or pick a preset</div>
            <div data-testid="icon-presets" style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'flex-start' }}>
              {ICON_PRESETS.map(p => {
                const stem = (iconSrc.split('?')[0].split('/').pop() || '');
                const selected = selectedPreset ? selectedPreset === p.src : p.match.some(m => stem.startsWith(m));
                return (
                  <button
                    key={p.src}
                    data-testid="icon-preset"
                    data-preset-src={p.src}
                    aria-pressed={selected}
                    disabled={iconApplying !== null}
                    onClick={() => applyIconPreset(p.src)}
                    style={{
                      display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4,
                      padding: 4, borderRadius: 12, cursor: 'pointer', background: 'none', fontFamily: 'inherit',
                      border: selected ? '2px solid var(--accent)' : '2px solid var(--border)',
                      opacity: iconApplying && iconApplying !== p.src ? 0.4 : 1,
                    }}
                  >
                    <img
                      src={p.src}
                      alt={p.label}
                      style={{ width: 44, height: 44, borderRadius: 10, objectFit: 'cover', display: 'block' }}
                    />
                    <span style={{ fontSize: 9, color: selected ? 'var(--accent)' : 'var(--text-tertiary)', fontWeight: selected ? 700 : 400 }}>
                      {iconApplying === p.src ? '…' : p.label}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
        {/* Honest post-apply status — favicon/tab updated live; never fakes the
            iOS home-screen icon (platform can't change an installed PWA's icon). */}
        {iconNote && (
          <div data-testid="icon-note" style={{ marginTop: 10, fontSize: 11, lineHeight: 1.4, color: iconNote.startsWith('✗') ? 'var(--danger)' : 'var(--text-secondary)' }}>
            {iconNote}
          </div>
        )}
      </Section>

      <Section title="Connection">
        <Row label="Status" value={connState} valueColor={connState === 'connected' ? 'var(--success)' : 'var(--danger)'} />
        <Row label="Server" value={window.location.origin} />
      </Section>

      <Section title="Usage">
        <Row label="Messages Today" value={usage.messagesToday} />
        <Row label="Total Sessions" value={usage.totalSessions} />
        <Row label="Uptime" value={usage.uptime} />
      </Section>

      <Section title="Notifications">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '4px 0' }}>
          <span style={{ color: 'var(--text-secondary)', fontSize: 14 }}>Push Notifications</span>
          {pushStatus === 'Not supported' ? (
            <span style={{ color: 'var(--text-tertiary)', fontSize: 12, fontFamily: 'Menlo, monospace' }}>Not supported</span>
          ) : (
            <Toggle value={pushStatus === 'Enabled'} onChange={handlePushToggle} />
          )}
        </div>
        {pushError && (
          <div style={{ color: 'var(--danger)', fontSize: 11, paddingTop: 4 }}>{pushError}</div>
        )}
        <div style={{ color: 'var(--text-tertiary)', fontSize: 11, paddingTop: 4 }}>
          {pushStatus === 'Not supported'
            ? 'Push notifications are not available in this browser.'
            : pushStatus === 'Enabled'
              ? 'You will receive notifications when sessions need attention.'
              : 'Enable to get notified when sessions need attention.'}
        </div>
        {pushStatus === 'Enabled' && (
          <button onClick={handlePushTest} style={{
            marginTop: 8, width: '100%', padding: '8px 0', border: 'none', borderRadius: 8,
            cursor: 'pointer', backgroundColor: 'var(--accent-bg)', color: 'var(--accent)', fontSize: 12,
          }}>Send Test Notification</button>
        )}
      </Section>

      <SelfWakeSection />

      {/* Sessions — placed directly under Self-Wake (cosmetic ordering, 2026-06-01).
          Same collapsible/content, no logic change. */}
      <CollapsibleSection title="Sessions" summary={`(${sessions.length})`} defaultOpen={false} testId="sessions-section">
        {sessions.length === 0 && (
          <div style={{ color: 'var(--text-tertiary)', fontSize: 13, padding: '4px 0' }}>No active sessions</div>
        )}
        {sessions.map(s => (
          <div key={s.id} style={{ display: 'flex', alignItems: 'center', padding: '6px 0', borderBottom: '1px solid var(--border)' }}>
            <div style={{
              width: 8, height: 8, borderRadius: 4, flexShrink: 0, marginRight: 8,
              backgroundColor: s.alive ? 'var(--success)' : 'var(--text-label)',
            }} />
            <span style={{ flex: 1, color: 'var(--text-primary)', fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const }}>
              {s.display || s.id?.slice(0, 12)}
            </span>
            <span style={{ color: 'var(--text-tertiary)', fontSize: 11, fontFamily: 'Menlo, monospace', marginLeft: 8 }}>
              {sessionAge(s)}
            </span>
          </div>
        ))}
      </CollapsibleSection>

      <CollapsibleSection title="Debug" summary={debugEnabled ? 'logging on' : ''} defaultOpen={false} testId="debug-section">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '4px 0' }}>
          <span style={{ color: 'var(--text-secondary)', fontSize: 14 }}>Remote Logging</span>
          <Toggle value={debugEnabled} onChange={handleDebugToggle} />
        </div>
        <Row label="WebSocket" value={wsState} valueColor={wsState === 'connected' ? 'var(--success)' : 'var(--text-tertiary)'} />
        {debugEnabled && (
          <>
            <div style={{
              marginTop: 8, maxHeight: 200, overflowY: 'auto', backgroundColor: 'var(--bg-primary)',
              borderRadius: 8, padding: 8, fontSize: 11, fontFamily: 'Menlo, monospace',
              color: 'var(--text-secondary)', lineHeight: 1.6,
              WebkitOverflowScrolling: 'touch' as any,
            }}>
              {debugLogs.length === 0 ? (
                <span style={{ color: 'var(--text-tertiary)' }}>No logs</span>
              ) : debugLogs.map((line, i) => (
                <div key={i} style={{ wordBreak: 'break-all' }}>{line}</div>
              ))}
            </div>
            <button onClick={handleClearLogs} style={{
              marginTop: 6, padding: '6px 0', border: 'none', borderRadius: 8, cursor: 'pointer',
              fontSize: 12, width: '100%', backgroundColor: 'var(--bg-hover)', color: 'var(--text-secondary)',
            }}>Clear Logs</button>
          </>
        )}
      </CollapsibleSection>

      <EnvManagerSection />

      <Section title="Account">
        <button onClick={() => { localStorage.removeItem('morph-auth'); location.reload(); }} style={{
          padding: '10px 0', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 14, width: '100%', textAlign: 'center',
          backgroundColor: 'var(--danger-bg)', color: 'var(--danger)',
        }}>Logout</button>
      </Section>
    </div>
  );
}

// ─── Heartbeat Section (per-environment) ───
// Self-Wake — orchestrator cycle cadence for the two instances (nerve / helm).
// Replaces the old per-environment "Heartbeat" view. Backend contract:
// relay /v2/system/selfwake → nerve/selfwake_config.py (cycle_interval_s, live-
// reloaded by loop_wrapper, no restart). One-click presets + a custom field both
// POST and take effect immediately. Tokens only; buttons inherit --font-body.
function SelfWakeSection() {
  const hdrs = () => ({ Authorization: `Bearer ${localStorage.getItem('morph-auth') || ''}`, 'Content-Type': 'application/json' });
  const [orch, setOrch] = useState<Record<string, any> | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [savingInst, setSavingInst] = useState<string | null>(null);
  // Per-instance hours input (string while editing). Seeded from the server value
  // and re-seeded after each save so it reflects the actually-applied/clamped value.
  const [hoursDraft, setHoursDraft] = useState<Record<string, string>>({});

  const secToHours = (s?: number) => (s ? +(s / 3600).toFixed(3) : 0); // +() trims trailing zeros

  const load = () => {
    setErr('');
    fetch('/v2/system/selfwake', { headers: hdrs() })
      .then(r => r.json())
      .then(d => {
        if (!d.ok) { setErr(d.error || 'failed to load'); return; }
        const o = d.orchestrators || {};
        setOrch(o);
        const seed: Record<string, string> = {};
        for (const inst of Object.keys(o)) seed[inst] = String(secToHours(o[inst]?.selfwake_interval_s));
        setHoursDraft(seed);
      })
      .catch(e => setErr(e?.message || 'failed to load'))
      .finally(() => setLoading(false));
  };
  useEffect(() => { load(); }, []);

  const applyInterval = async (inst: string, seconds: number) => {
    setSavingInst(inst);
    setErr('');
    try {
      const r = await fetch('/v2/system/selfwake', { method: 'POST', headers: hdrs(), body: JSON.stringify({ instance: inst, seconds }) });
      const d = await r.json();
      if (d.ok) load(); else setErr(d.error || 'save failed');
    } catch (e: any) { setErr(e?.message || 'save failed'); }
    setSavingInst(null);
  };

  const fmtHours = (s?: number) => {
    if (!s) return '—';
    return `${secToHours(s)}h`;
  };
  const saveHours = (inst: string) => {
    const h = parseFloat(hoursDraft[inst]);
    if (!Number.isFinite(h) || h <= 0) return;
    applyInterval(inst, Math.round(h * 3600)); // server clamps to its safe range
  };

  const inputStyle: React.CSSProperties = {
    width: 72, padding: '6px 8px', borderRadius: 8, border: '1px solid var(--border-input)',
    backgroundColor: 'var(--bg-hover)', color: 'var(--text-primary)', fontSize: 13,
    boxSizing: 'border-box', fontFamily: 'inherit',
  };

  return (
    <Section title="Self-Wake">
      <div style={{ color: 'var(--text-tertiary)', fontSize: 12, marginBottom: 12, lineHeight: 1.5 }}>
        How often each orchestrator wakes its cycle loop. Applies live — no restart.
      </div>
      {err && <div style={{ color: 'var(--danger)', fontSize: 12, marginBottom: 8 }}>{err}</div>}
      {loading && !orch ? (
        <div style={{ color: 'var(--text-tertiary)', fontSize: 13, padding: '4px 0' }}>Loading…</div>
      ) : (
        ['nerve', 'helm'].map((inst, i) => {
          const o = orch?.[inst];
          const cur = o?.selfwake_interval_s as number | undefined;
          const busy = savingInst === inst;
          return (
            <div key={inst} data-orch={inst} style={{ paddingTop: i === 0 ? 0 : 14, marginTop: i === 0 ? 0 : 14, borderTop: i === 0 ? 'none' : '1px solid var(--border)' }}>
              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 8 }}>
                <span style={{ color: 'var(--text-primary)', fontSize: 14, fontWeight: 600 }}>{inst}</span>
                <span data-orch-current={inst} style={{ color: 'var(--text-tertiary)', fontSize: 12 }}>
                  every {fmtHours(cur)}{busy ? ' · saving…' : ''}
                </span>
              </div>
              {/* Direct number input + "hours" unit (no selector). Enter or Save writes back + cadence changes live. */}
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <input
                  data-orch-input={inst}
                  type="number" min={0.05} step={0.25} inputMode="decimal" placeholder="2"
                  value={hoursDraft[inst] ?? ''} disabled={busy}
                  onChange={e => setHoursDraft(c => ({ ...c, [inst]: e.target.value }))}
                  onKeyDown={e => { if (e.key === 'Enter') saveHours(inst); }}
                  style={inputStyle}
                />
                <span style={{ color: 'var(--text-secondary)', fontSize: 13 }}>hours</span>
                <button
                  data-orch-save={inst}
                  disabled={busy || !hoursDraft[inst]} onClick={() => saveHours(inst)}
                  style={{ padding: '6px 16px', borderRadius: 8, border: 'none', cursor: 'pointer', backgroundColor: 'var(--accent)', color: 'var(--text-primary)', fontSize: 12, fontWeight: 600, fontFamily: 'inherit', marginLeft: 'auto', opacity: (busy || !hoursDraft[inst]) ? 0.5 : 1 }}
                >{busy ? '…' : 'Save'}</button>
              </div>
            </div>
          );
        })
      )}
      <div style={{ color: 'var(--text-tertiary)', fontSize: 11, marginTop: 12 }}>Enter hours (e.g. 0.25 = 15 min, 12 = 12 h). Clamped to the orchestrator's safe range (2 min – 24 h) server-side.</div>
    </Section>
  );
}

function EnvManagerSection() {
  const [envs, setEnvs] = useState<EnvConfig[]>(getEnvironments);
  const [adding, setAdding] = useState(false);
  const [manageOpen, setManageOpen] = useState(false); // config (add/remove) folded by default — minimal view
  const [form, setForm] = useState({ label: '', relayUrl: '', token: '' });

  const save = (next: EnvConfig[]) => { saveEnvironments(next); setEnvs(next); };

  const handleAdd = () => {
    if (!form.relayUrl.trim()) return;
    const id = `env_${Date.now()}`;
    save([...envs, { id, label: form.label || form.relayUrl, relayUrl: form.relayUrl.trim(), token: form.token.trim() || undefined, maxSessions: 6 }]);
    setForm({ label: '', relayUrl: '', token: '' });
    setAdding(false);
  };

  const handleRemove = (id: string) => {
    if (id === 'workspace') return; // can't remove primary
    save(envs.filter(e => e.id !== id));
  };

  const inputStyle = {
    width: '100%', padding: '8px 10px', borderRadius: 8, border: '1px solid var(--border-input)',
    backgroundColor: 'var(--bg-hover)', color: 'var(--text-primary)', fontSize: 13, boxSizing: 'border-box' as const,
    marginBottom: 6, fontFamily: 'Menlo, monospace',
  };

  return (
    // Renamed Environments → "Devices". Premium collapsible section (default
    // folded), consistent with Sessions/Debug. Inside: clean device cards; the
    // add/remove config stays behind a "Manage" toggle. All config preserved.
    <CollapsibleSection title="Devices" summary={`(${envs.length})`} defaultOpen={false} testId="devices-section">
      <div data-testid="devices-list">
        {envs.map(e => (
          <div key={e.id} data-device-id={e.id} style={{ display: 'flex', alignItems: 'center', padding: '6px 0', borderBottom: '1px solid var(--border)' }}>
            <div style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: 'var(--success)', marginRight: 8, flexShrink: 0 }} />
            <span style={{ flex: 1, color: 'var(--text-primary)', fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const }}>{e.label}</span>
            {manageOpen && e.id !== 'workspace' && (
              <button onClick={() => handleRemove(e.id)} style={{ border: 'none', background: 'none', color: 'var(--danger)', fontSize: 18, cursor: 'pointer', padding: '0 4px', lineHeight: 1 }}>×</button>
            )}
          </div>
        ))}
      </div>

      {/* Manage toggle — folds the add/remove config (low-frequency). */}
      <button
        data-testid="devices-manage-toggle"
        aria-expanded={manageOpen}
        onClick={() => { setManageOpen(o => !o); if (manageOpen) { setAdding(false); } }}
        style={{ marginTop: 8, background: 'none', border: 'none', color: 'var(--text-tertiary)', fontSize: 12, fontFamily: 'inherit', cursor: 'pointer', padding: '2px 0', display: 'flex', alignItems: 'center', gap: 4 }}
      >
        {manageOpen ? '▾' : '▸'} Manage
      </button>

      {manageOpen && (
        <div data-testid="devices-manage" style={{ marginTop: 4 }}>
          {adding ? (
            <div style={{ marginTop: 6 }}>
              <input placeholder="Label (e.g. TR Machine)" value={form.label} onChange={e => setForm(f => ({...f, label: e.target.value}))} style={inputStyle} />
              <input placeholder="Relay URL" value={form.relayUrl} onChange={e => setForm(f => ({...f, relayUrl: e.target.value}))} style={inputStyle} />
              <input placeholder="Auth Token" type="password" value={form.token} onChange={e => setForm(f => ({...f, token: e.target.value}))} style={inputStyle} />
              <div style={{ display: 'flex', gap: 6, marginTop: 2 }}>
                <button onClick={() => { setAdding(false); setForm({ label: '', relayUrl: '', token: '' }); }} style={{ flex: 1, padding: '8px 0', border: 'none', borderRadius: 8, cursor: 'pointer', backgroundColor: 'var(--bg-hover)', color: 'var(--text-secondary)', fontSize: 13, fontFamily: 'inherit' }}>Cancel</button>
                <button onClick={handleAdd} style={{ flex: 1, padding: '8px 0', border: 'none', borderRadius: 8, cursor: 'pointer', backgroundColor: 'var(--accent)', color: 'var(--text-primary)', fontSize: 13, fontWeight: 600, fontFamily: 'inherit' }}>Add</button>
              </div>
            </div>
          ) : (
            <button onClick={() => setAdding(true)} style={{ marginTop: 4, width: '100%', padding: '8px 0', border: 'none', borderRadius: 8, cursor: 'pointer', backgroundColor: 'var(--accent-bg)', color: 'var(--accent)', fontSize: 13, fontFamily: 'inherit' }}>+ Add Device</button>
          )}
        </div>
      )}
    </CollapsibleSection>
  );
}

function Section({ title, children }: { title: React.ReactNode; children: React.ReactNode }) {
  return (
    <div style={{ marginBottom: 20 }}>
      <div style={{ color: 'var(--text-label)', fontSize: 13, fontWeight: 600, textTransform: 'uppercase', marginBottom: 8, letterSpacing: 0.5 }}>{title}</div>
      <div style={{ backgroundColor: 'var(--bg-card)', borderRadius: 12, padding: 12 }}>{children}</div>
    </div>
  );
}

// Collapsible Config section (additive) — a single ELEVATED card whose header is
// the toggle. Premium, not a cramped little strip: generous padding, a real
// rotating SVG chevron, a divider, and a smooth height/opacity transition for the
// body (framer-motion = the app's animation language). Body mounts only when open.
// All colors/spacing/sizes via design tokens — no hardcoded hex.
function CollapsibleSection({ title, summary, defaultOpen = false, testId, children }: { title: React.ReactNode; summary?: React.ReactNode; defaultOpen?: boolean; testId?: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div style={{ marginBottom: 16, backgroundColor: 'var(--bg-card)', borderRadius: 14, border: '1px solid var(--border)', overflow: 'hidden' }}>
      <button
        data-testid={testId}
        data-open={open ? '1' : '0'}
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
        style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%',
          background: 'none', border: 'none', cursor: 'pointer', padding: '16px 18px', textAlign: 'left',
          // <button> does NOT inherit font-family by default → it would render the
          // header in the UA font (Arial), mismatching the app's --font-body. Force
          // inherit so the header type === every other tab's text.
          fontFamily: 'inherit',
          WebkitTapHighlightColor: 'transparent' as any, touchAction: 'manipulation',
        }}
      >
        <span style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 }}>
          {/* Identical type scale to the plain <Section> header (the app norm):
              var(--text-label), 13px / 600 / uppercase / letter-spacing 0.5.
              No invented font size/weight — inherits --font-body like every tab. */}
          <span style={{ color: 'var(--text-label)', fontSize: 13, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5 }}>{title}</span>
          {summary != null && <span style={{ color: 'var(--text-tertiary)', fontSize: 12, fontWeight: 400, whiteSpace: 'nowrap' }}>{summary}</span>}
        </span>
        <motion.span
          aria-hidden
          animate={{ rotate: open ? 90 : 0 }}
          transition={{ duration: 0.2, ease: 'easeInOut' }}
          style={{ display: 'inline-flex', color: 'var(--text-secondary)', flexShrink: 0, marginLeft: 12 }}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6l6 6-6 6" /></svg>
        </motion.span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.24, ease: [0.4, 0, 0.2, 1] }}
            style={{ overflow: 'hidden' }}
          >
            <div style={{ borderTop: '1px solid var(--border)', padding: '14px 18px 16px' }}>{children}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function Row({ label, value, valueColor }: { label: string; value: string; valueColor?: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '4px 0' }}>
      <span style={{ color: 'var(--text-secondary)', fontSize: 14 }}>{label}</span>
      <span style={{ color: valueColor || 'var(--text-primary)', fontSize: 14, fontFamily: 'Menlo, monospace' }}>{value}</span>
    </div>
  );
}

// ─── Content Pipeline Tabs (Drafts / Schedule / Posted) ───
// Single source: nerve/state/content_queue.json via relay endpoints.
const queueCardStyle: React.CSSProperties = {
  backgroundColor: 'var(--bg-card)', borderRadius: 12, padding: 16,
  border: '1px solid var(--border-input)', marginBottom: 12,
};
const queueBtnBase: React.CSSProperties = {
  flex: 1, padding: '10px 0', border: '1px solid var(--border-input)', borderRadius: 8,
  fontSize: 14, fontWeight: 600, cursor: 'pointer', backgroundColor: 'transparent', color: 'var(--text-primary)',
  // iOS Safari adds ~300ms tap delay unless touch-action is set; without it,
  // a quick tap on Approve can feel unresponsive enough that the user taps
  // again, queueing a second action.
  touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' as any,
};
const queueAuth = () => localStorage.getItem('morph-auth') || '';

// Stale-while-revalidate cache for queue data — persisted to localStorage so a
// cold remount (iOS evicting a backgrounded PWA) renders the LAST asks/drafts
// instantly instead of a blank loading state, then revalidates in the
// background. Keep payloads small; localStorage is sync + size-limited.
function loadQueueCache<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch { return fallback; }
}
function saveQueueCache(key: string, data: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(data)); } catch { /* quota/full — non-fatal */ }
}

function QueuePill({ children }: { children: React.ReactNode }) {
  return <span style={{ fontSize: 11, padding: '2px 8px', borderRadius: 4, backgroundColor: 'transparent', color: 'var(--text-secondary)', border: '1px solid var(--border-input)' }}>{children}</span>;
}

// ─── Channel logo (additive, design-token colored) ───
// Small per-channel mark shown at the head of each approval card's pill row.
// Brand glyphs are rendered monochrome via `currentColor` = var(--text-secondary)
// so they adapt to every theme (no hardcoded brand hex — respects the token rule).
// Blog uses the site favicon. Unknown channels render nothing (layout untouched).
function ChannelLogo({ channel }: { channel?: string }) {
  if (!channel) return null;
  // Normalize: lowercase, strip a trailing _reply/_post/_thread qualifier.
  const key = String(channel).toLowerCase().replace(/_(reply|post|thread|dm)$/, '');
  const wrap: React.CSSProperties = {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    width: 18, height: 18, borderRadius: 4, flexShrink: 0,
    border: '1px solid var(--border-input)', color: 'var(--text-secondary)',
    fontSize: 9, fontWeight: 700, letterSpacing: 0.2,
  };
  const svg = (path: string, label: string) => (
    <span role="img" aria-label={label} title={label} style={wrap}>
      <svg viewBox="0 0 24 24" width={11} height={11} fill="currentColor" aria-hidden="true">
        <path d={path} />
      </svg>
    </span>
  );
  switch (key) {
    case 'x': case 'twitter':
      return svg('M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z', 'X');
    case 'reddit':
      return svg('M24 11.779c0-1.459-1.192-2.645-2.657-2.645-.715 0-1.363.286-1.84.746-1.81-1.191-4.259-1.949-6.971-2.046l1.483-4.669 4.016.941-.006.058c0 1.193.975 2.163 2.174 2.163 1.198 0 2.172-.97 2.172-2.163s-.975-2.164-2.172-2.164c-.92 0-1.704.574-2.021 1.379l-4.329-1.015c-.189-.046-.381.063-.44.249l-1.654 5.207c-2.747.076-5.235.83-7.066 2.034-.476-.45-1.119-.728-1.826-.728C1.192 9.135 0 10.321 0 11.779c0 1.07.645 1.984 1.564 2.39-.038.222-.057.448-.057.677 0 3.426 4.005 6.211 8.929 6.211s8.929-2.785 8.929-6.211c0-.229-.020-.456-.057-.677.918-.406 1.563-1.32 1.563-2.39zM6.276 13.121c0-.929.755-1.684 1.684-1.684s1.684.755 1.684 1.684-.755 1.684-1.684 1.684-1.684-.755-1.684-1.684zm9.788 4.464c-.927.927-2.706.999-3.227.999-.521 0-2.3-.072-3.227-.999-.138-.138-.138-.362 0-.5.138-.138.362-.138.5 0 .585.585 1.834.793 2.727.793.893 0 2.142-.208 2.727-.793.138-.138.362-.138.5 0 .138.138.138.362 0 .5zm-.272-2.78c-.929 0-1.684-.755-1.684-1.684s.755-1.684 1.684-1.684 1.684.755 1.684 1.684-.755 1.684-1.684 1.684z', 'Reddit');
    case 'linkedin':
      return svg('M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433a2.062 2.062 0 0 1-2.063-2.065 2.064 2.064 0 1 1 2.063 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.225 0z', 'LinkedIn');
    case 'hn': case 'hackernews': case 'ycombinator':
      return svg('M0 24V0h24v24H0zM6.951 5.896l4.112 7.708v5.064h1.583v-4.972l4.148-7.799h-1.749l-2.457 4.875c-.372.745-.688 1.434-.688 1.434s-.297-.708-.651-1.434L8.831 5.896h-1.88z', 'Hacker News');
    case 'ih': case 'indiehackers':
      return <span role="img" aria-label="IndieHackers" title="IndieHackers" style={wrap}>IH</span>;
    case 'blog':
      return <span role="img" aria-label="Blog" title="Blog" style={{ ...wrap, border: 'none' }}><img src="/favicon-v4.png" width={16} height={16} alt="" style={{ borderRadius: 4, display: 'block' }} /></span>;
    default:
      return null;
  }
}

// ─── Shared refresh-UX helpers (foreground refetch · last-updated · pull-to-refresh) ───

// "updated Xs ago" label that re-renders itself on a ~5s tick so it stays live.
function useUpdatedAgo(ts: number | null): string {
  const [, force] = useState(0);
  useEffect(() => {
    // PAUSE the 5s "updated Xs ago" re-render while the user is typing. This
    // force-update re-renders the WHOLE Asks/Drafts tab (cards, blog-preview
    // iframes) every 5s; firing it mid-typing is the residual cause of the list
    // "jumping" even after the fetch poll was gated. The label catches up on the
    // next tick after the field blurs — a few seconds of staleness is invisible.
    const t = setInterval(() => { if (!isUserEditing()) force(x => x + 1); }, 5000);
    return () => clearInterval(t);
  }, []);
  if (!ts) return '';
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 5) return 'updated just now';
  if (s < 60) return `updated ${s}s ago`;
  if (s < 3600) return `updated ${Math.floor(s / 60)}m ago`;
  return `updated ${Math.floor(s / 3600)}h ago`;
}

// Refetch when the PWA returns to the foreground — the mobile-critical fix.
// Mirrors EnvironmentGroup's _visResumeCount/visKey pattern, but calls the
// fetcher directly via a ref so the latest closure (current setState/refs) runs.
// On background→foreground, stale data is the #1 mobile complaint.
function useVisibilityRefetch(fn: () => void) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'visible') ref.current(); };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);
}

// True while the user is actively editing a field. The 10s list polls below
// must not run during typing.
function isUserEditing(): boolean {
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable;
}

// Background list poll that PAUSES while the user is typing. The 10s refetch
// replaces the asks/drafts arrays → re-render; firing it mid-typing makes the
// cards/scroll "run around" and the focused input lose its place (user's words:
// "draft 老 refresh… 一直跳来跳去, 没办法打完字"). So a tick is skipped whenever an
// input/textarea/contenteditable is focused, and a one-shot catch-up fetch runs
// once on blur so the list is fresh the moment the user stops typing. Mount,
// manual Refresh, pull-to-refresh and visibility-resume fetches are unaffected —
// those are user-initiated or happen while no field is focused.
function useGuardedPoll(fn: () => void, ms: number, label?: string) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    ref.current(); // initial load — nothing is focused on mount, so never skipped
    let deferred = false;
    const t = setInterval(() => {
      if (isUserEditing()) { // typing → skip, remember to catch up
        deferred = true;
        // DIAGNOSTIC: prove on the real device that the poll is actually being
        // skipped while typing (bug B). If this NEVER logs while the user reports
        // jumping, the live bundle predates the gate (master-bug hypothesis).
        clientLog('poll_skip', { label, focused: (document.activeElement as HTMLElement | null)?.getAttribute?.('data-field') || (document.activeElement?.tagName ?? null) });
        return;
      }
      ref.current();
    }, ms);
    // focusout fires before activeElement settles on the next target, so defer
    // the check a tick: only catch up if focus left fields entirely (not moved
    // input→input, where the user is still editing).
    const onBlur = () => {
      setTimeout(() => {
        if (deferred && !isUserEditing()) { deferred = false; clientLog('poll_catchup', { label }); ref.current(); }
      }, 0);
    };
    document.addEventListener('focusout', onBlur);
    return () => { clearInterval(t); document.removeEventListener('focusout', onBlur); };
  }, [ms]);
}

// Lightweight pull-to-refresh for a vertically-scrolling container. Engages only
// when scrolled to the very top, applies rubber-band resistance, and fires
// onRefresh once the pull passes PTR_THRESHOLD on release.
const PTR_THRESHOLD = 64;
function usePullToRefresh(scrollRef: React.RefObject<HTMLElement | null>, onRefresh: () => void | Promise<void>) {
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const startY = useRef<number | null>(null);
  // Mirror pull/refreshing into refs: touchstart→move→end can fire in one
  // synchronous batch (and do in tests), so onTouchEnd must read live values,
  // not the not-yet-committed state.
  const pullRef = useRef(0);
  const refreshingRef = useRef(false);
  const setPullBoth = (v: number) => { pullRef.current = v; setPull(v); };
  const onTouchStart = (e: React.TouchEvent) => {
    const el = scrollRef.current;
    startY.current = (el && el.scrollTop <= 0 && !refreshingRef.current) ? e.touches[0].clientY : null;
  };
  const onTouchMove = (e: React.TouchEvent) => {
    if (startY.current == null) return;
    const dy = e.touches[0].clientY - startY.current;
    if (dy <= 0) { setPullBoth(0); return; }
    setPullBoth(Math.min(dy * 0.5, PTR_THRESHOLD + 24)); // rubber-band: halve travel
  };
  const onTouchEnd = async () => {
    if (startY.current == null) return;
    startY.current = null;
    if (pullRef.current >= PTR_THRESHOLD && !refreshingRef.current) {
      refreshingRef.current = true;
      setRefreshing(true);
      setPullBoth(PTR_THRESHOLD);
      try { await onRefresh(); } catch {}
      refreshingRef.current = false;
      setRefreshing(false);
    }
    setPullBoth(0);
  };
  return { pull, refreshing, handlers: { onTouchStart, onTouchMove, onTouchEnd } };
}

// Visual indicator that rides above the list as the user pulls down.
function PullIndicator({ pull, refreshing }: { pull: number; refreshing: boolean }) {
  const ready = pull >= PTR_THRESHOLD;
  const h = refreshing ? PTR_THRESHOLD : pull;
  return (
    <div data-testid="pull-indicator" style={{
      height: h, overflow: 'hidden', flexShrink: 0,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      transition: (refreshing || pull === 0) ? 'height 0.2s ease' : 'none',
      color: 'var(--text-tertiary)', fontSize: 12, fontFamily: 'Menlo, monospace',
    }}>
      {refreshing
        ? <span>Refreshing…</span>
        : <span style={{ display: 'inline-block', transform: `rotate(${ready ? 180 : 0}deg)`, transition: 'transform 0.15s ease', fontSize: 16 }}>↓</span>}
    </div>
  );
}

// Tracks whether a scroll container is at (within 60px of) its bottom. Re-checks
// on the provided deps (e.g. list length) so the jump-to-bottom pill hides once
// new content has been consumed. Returns the live flag + an onScroll handler.
function useAtBottom(scrollRef: React.RefObject<HTMLElement | null>, deps: any[] = []) {
  const [atBottom, setAtBottom] = useState(true);
  const recompute = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 60);
  }, [scrollRef]);
  // Re-check after content changes (a longer list when at top → pill appears).
  useEffect(() => { recompute(); /* eslint-disable-next-line */ }, deps);
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    setAtBottom(true);
  }, [scrollRef]);
  return { atBottom, onScroll: recompute, scrollToBottom };
}

// Gemini-style jump-to-bottom pill: centered, circular, 44px, shown ONLY when
// the user has scrolled up off the bottom. The parent MUST be position:relative
// and non-scrolling (the pill floats over the visible viewport, not the content).
function JumpToBottomPill({ visible, onClick }: { visible: boolean; onClick: () => void }) {
  return (
    <AnimatePresence>
      {visible && (
        <motion.button
          key="jump-to-bottom"
          data-testid="scroll-to-bottom"
          aria-label="Scroll to bottom"
          onClick={onClick}
          initial={{ opacity: 0, y: 8, scale: 0.85 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 8, scale: 0.85 }}
          transition={{ duration: 0.16 }}
          style={{
            // Center via `left: calc(50% - half-width)` — NOT translateX(-50%):
            // framer-motion drives `transform` (y/scale) on this motion.button and
            // would overwrite a translateX, leaving it ~22px off-center.
            position: 'absolute', bottom: 16, left: 'calc(50% - 22px)',
            width: 44, height: 44, borderRadius: '50%', cursor: 'pointer',
            border: '1px solid var(--border)', backgroundColor: 'var(--bg-elevated)',
            color: 'var(--text-primary)', fontSize: 20, lineHeight: '20px',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            boxShadow: '0 2px 10px var(--bg-overlay)',
            WebkitBackdropFilter: 'blur(8px)', backdropFilter: 'blur(8px)',
            touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' as any,
            zIndex: 20,
          }}
        >↓</motion.button>
      )}
    </AnimatePresence>
  );
}

// Keep a focused input visible above the iOS soft keyboard — NATIVE.
//
// 2026-05-30 root-fix: every prior version of this (delta-scroll on visualViewport
// resize/scroll, debounced reveal math, #root position:fixed pinning) FOUGHT the
// browser and on real iOS Safari sank the content behind the keyboard. Playwright
// on desktop tested green and fooled us. We stop computing keyboard geometry in JS.
//
// New model: index.html shrinks the content height to the visible viewport on
// keyboard open (height only, no reposition) + `interactive-widget=resizes-content`
// in the viewport meta. The layout therefore already sits above the keyboard. The
// only thing left is to bring a field that's scrolled off-screen into view — and we
// let the BROWSER do that with a single native `scrollIntoView({block:'center'})`.
// One shot, after ~300ms so iOS has finished animating the keyboard in and settled
// the (now shorter) layout. No visualViewport listeners, no per-frame loop.
function useKeyboardPin() {
  return useCallback((e: React.FocusEvent<HTMLElement>) => {
    const el = e.currentTarget;
    setTimeout(() => {
      try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch {}
    }, 300);
  }, []);
}

// Blog preview CSS — a clean, readable article style (with a CJK-capable font
// stack for the bilingual ZH/EN posts) so the rendered preview looks like an
// actual blog post instead of raw HTML source.
const BLOG_PREVIEW_CSS = `
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body { background: #fff; color: #1a1a1a; line-height: 1.7;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
      "Hiragino Sans GB", "Microsoft YaHei", Roboto, Helvetica, Arial, sans-serif; }
  article { max-width: 680px; margin: 0 auto; padding: 20px 18px; font-size: 16px; }
  article > *:first-child { margin-top: 0; }
  h1 { font-size: 1.6em; } h2 { font-size: 1.3em; } h3 { font-size: 1.1em; }
  h1, h2, h3 { line-height: 1.3; margin: 26px 0 12px; font-weight: 700; }
  p { margin: 0 0 16px; }
  strong { font-weight: 650; }
  a { color: #3b5bdb; }
  code { background: #f1f1f3; padding: 2px 5px; border-radius: 4px;
    font-family: "SF Mono", Menlo, Consolas, monospace; font-size: 0.88em; }
  pre { background: #f1f1f3; padding: 12px 14px; border-radius: 8px; overflow: auto; }
  pre code { background: none; padding: 0; }
  blockquote { border-left: 3px solid #ddd; margin: 16px 0; padding: 4px 0 4px 16px; color: #555; }
  img { max-width: 100%; height: auto; border-radius: 8px; }
  ul, ol { padding-left: 22px; margin: 0 0 16px; }
  hr, .section-divider { height: 1px; background: #e5e5e5; border: 0; margin: 26px 0; }
`;

// Renders a draft body. For the blog channel the body is HTML (frontmatter
// already stripped by the relay's enrichDraft), so show a rendered, blog-styled
// preview (default) inside a sandboxed iframe, with a Source toggle. For every
// other channel — and always in the DOM, even when the blog preview is showing —
// keep the <pre data-field="body"> so plain-text channels and the existing
// body-render tests behave unchanged.
const draftBodyPreStyle: React.CSSProperties = {
  backgroundColor: 'var(--bg-input)', color: 'var(--text-primary)',
  padding: '10px 12px', borderRadius: 6, marginBottom: 10,
  fontFamily: 'Menlo, Monaco, "SF Mono", Consolas, monospace',
  fontSize: 12, lineHeight: 1.5,
  whiteSpace: 'pre-wrap', wordBreak: 'break-word',
  maxHeight: 320, overflowY: 'auto',
};
function DraftBody({ body, channel }: { body?: string; channel?: string }) {
  const isBlog = channel === 'blog';
  const [mode, setMode] = useState<'rendered' | 'source'>(isBlog ? 'rendered' : 'source');
  if (!body) return null;
  const pre = (
    <pre data-field="body" style={{ ...draftBodyPreStyle, display: isBlog && mode === 'rendered' ? 'none' : 'block' }}>{body}</pre>
  );
  if (!isBlog) return pre;
  const srcDoc = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${BLOG_PREVIEW_CSS}</style></head><body><article>${body}</article></body></html>`;
  return (
    <div data-field="blog-body" style={{ marginBottom: 10 }}>
      <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
        {(['rendered', 'source'] as const).map(m => (
          <button key={m} data-mode={m} onClick={() => setMode(m)} style={{
            padding: '4px 12px', borderRadius: 6, fontSize: 12, cursor: 'pointer',
            border: '1px solid var(--border-input)',
            backgroundColor: mode === m ? 'var(--accent-bg)' : 'transparent',
            color: mode === m ? 'var(--accent)' : 'var(--text-secondary)',
            fontWeight: mode === m ? 600 : 400,
            touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' as any,
          }}>{m === 'rendered' ? 'Preview' : 'Source'}</button>
        ))}
      </div>
      {mode === 'rendered' && (
        <iframe
          data-field="blog-preview"
          title="Blog preview"
          sandbox=""
          srcDoc={srcDoc}
          style={{ width: '100%', height: 380, border: '1px solid var(--border-input)', borderRadius: 6, background: '#fff', display: 'block', marginBottom: 6 }}
        />
      )}
      {pre}
    </div>
  );
}

// Memoized pending-draft card. With TanStack Query's structuralSharing, an
// unchanged draft keeps the SAME object reference across polls, so React.memo
// here means a background poll that returns identical data re-renders ZERO
// cards — no reconciliation churn, no <img>/<iframe> touch, nothing moves.
// Only the card the user is actively rejecting (rejectText changes) or the two
// cards whose acting-state flips re-render. All callbacks are stable
// (useCallback in the parent) and rejectText is '' for non-active cards so the
// memo comparison stays cheap and effective.
const DraftCard = React.memo(function DraftCard({
  d, isRejecting, rejectText, isActing, onApprove, onRejectOpen, onRejectChange, onRejectSubmit, onRejectSkip, onRejectCancel, pinField,
}: {
  d: any; isRejecting: boolean; rejectText: string; isActing: boolean;
  onApprove: (id: string) => void;
  onRejectOpen: (id: string) => void;
  onRejectChange: (text: string) => void;
  onRejectSubmit: (id: string, text: string) => void;
  onRejectSkip: (id: string) => void;
  onRejectCancel: () => void;
  pinField: (e: React.FocusEvent<HTMLElement>) => void;
}) {
  return (
    <div data-item-id={d.id} data-status="pending" style={queueCardStyle}>
      <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <ChannelLogo channel={d.channel} />
        <QueuePill>{d.channel}</QueuePill>
        {d.target_author && <QueuePill>→ {d.target_author}</QueuePill>}
        {d.tags && d.tags.slice(0, 3).map((t: string) => <QueuePill key={t}>{t}</QueuePill>)}
      </div>
      <div style={{ color: 'var(--text-primary)', fontSize: 14, lineHeight: 1.4, marginBottom: 10, fontWeight: 500 }}>{d.title}</div>
      {d.angle && (
        <div style={{ color: 'var(--text-secondary)', fontSize: 12, fontStyle: 'italic', marginBottom: 10, lineHeight: 1.4 }}>
          angle: {d.angle}
        </div>
      )}
      <DraftBody body={d.body} channel={d.channel} />
      <div style={{ color: 'var(--text-tertiary)', fontSize: 11, marginBottom: 10 }}>
        {d.id} · submitted {(d.submitted_at || '').slice(0, 10)}
      </div>
      {isRejecting ? (
        <div data-reject-box style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <textarea
            data-field="reject-reason"
            autoFocus
            value={rejectText}
            onChange={e => onRejectChange(e.target.value)}
            onFocus={(e) => { clientLog('field_focus', { tab: 'drafts', id: d.id, scrollTop: e.currentTarget.closest('[data-tab]')?.scrollTop }); pinField(e); }}
            onBlur={(e) => clientLog('field_blur', { tab: 'drafts', id: d.id, len: (e.currentTarget.value || '').length })}
            placeholder="Why reject? Helps the rewrite — e.g. 'too AI, scrub the em-dashes'"
            rows={3}
            style={{
              width: '100%', boxSizing: 'border-box', resize: 'none', display: 'block',
              backgroundColor: 'var(--bg-input)', color: 'var(--text-primary)',
              border: '1px solid var(--border-input)', borderRadius: 8,
              padding: '10px 12px', fontSize: 16, lineHeight: 1.5, fontFamily: 'inherit',
            }}
          />
          <div style={{ display: 'flex', gap: 8 }}>
            <button data-action="reject-submit" onClick={() => onRejectSubmit(d.id, rejectText)} disabled={!rejectText.trim()} style={{ ...queueBtnBase, opacity: rejectText.trim() ? 1 : 0.5, color: 'var(--danger)' }}>Reject</button>
            <button data-action="reject-skip" onClick={() => onRejectSkip(d.id)} style={queueBtnBase}>Skip reason</button>
            <button data-action="reject-cancel" onClick={onRejectCancel} style={queueBtnBase}>Cancel</button>
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', gap: 8 }}>
          <button data-action="approve" onClick={() => onApprove(d.id)} disabled={isActing} style={queueBtnBase}>
            {isActing ? '...' : 'Approve'}
          </button>
          <button data-action="reject" onClick={() => onRejectOpen(d.id)} disabled={isActing} style={queueBtnBase}>
            {isActing ? '...' : 'Reject'}
          </button>
        </div>
      )}
    </div>
  );
});

// Newest-first sort by an ISO timestamp field. Posted uses `published_at`,
// scheduled uses `scheduled_for` (the same fields the cards already display) —
// the relay returns these unordered, which read as confusing. Items with a
// missing/unparseable timestamp sink to the bottom (Date.parse → NaN → 0).
// Returns a NEW array (never mutates the source) so callers stay referentially
// honest; cards are keyed by id so React reconciles in place (no flash/remount).
function sortByTimeDesc<T extends Record<string, any>>(items: T[], field: string): T[] {
  return [...items].sort((a, b) => (Date.parse(b?.[field]) || 0) - (Date.parse(a?.[field]) || 0));
}

// Fetch pending drafts + scheduled in one shot for the useQuery queryFn. Throws
// on a hard failure so TanStack keeps the last good `data` (list never blanks);
// the relay also serves last-good, so a transient content_pm hiccup is invisible.
async function fetchDraftsAndSchedule(): Promise<{ pending: any[]; scheduled: any[] }> {
  const [r1, r2] = await Promise.all([
    fetch('/v1/drafts', { headers: { Authorization: `Bearer ${queueAuth()}` } }),
    fetch('/v1/schedule', { headers: { Authorization: `Bearer ${queueAuth()}` } }),
  ]);
  // Throw if EITHER endpoint hard-fails so TanStack keeps the last good combined
  // data (list never blanks). A partial failure can't be merged into one query
  // result without discarding the other half — the next poll restores freshness.
  if (!r1.ok || !r2.ok) throw new Error(`drafts ${r1.status} / schedule ${r2.status}`);
  const d1 = await r1.json();
  const d2 = await r2.json();
  return { pending: d1?.drafts || [], scheduled: d2?.scheduled || [] };
}

function DraftsTab({ keyboardOpen, embedded }: { keyboardOpen?: boolean; embedded?: boolean }) {
  const pinField = useKeyboardPin();
  const qc = useQueryClient();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null); // card showing the reason box
  const [rejectText, setRejectText] = useState('');
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [postedOpen, setPostedOpen] = useState(false);
  const [postedItems, setPostedItems] = useState<any[]>([]);
  const [postedLoading, setPostedLoading] = useState(false);

  // Tombstone cache: ids the user just acted on. Background polling +
  // post-action refetch frequently return the item as still-pending for
  // a few seconds (backend eventual consistency), making the just-approved
  // card "pop back up". Hide acted ids for 30s to mask that lag.
  const actedIds = useRef<Map<string, number>>(new Map());

  // ─── Data: TanStack Query (replaces the hand-rolled poll+setState) ───
  // structuralSharing (default) keeps unchanged drafts referentially stable so
  // memoized DraftCards don't re-render; placeholderData:keepPreviousData +
  // last-good `data` on a failed/empty refetch mean a populated list NEVER
  // blanks → zero flash. isLoading (first paint only) drives the spinner;
  // isFetching (background) shows nothing.
  const { data, isLoading, dataUpdatedAt, refetch } = useQuery({
    queryKey: ['drafts'],
    queryFn: fetchDraftsAndSchedule,
    refetchInterval: false, // poll is driven by useGuardedPoll (pauses while typing)
    placeholderData: keepPreviousData,
    // Paint instantly from the last-seen localStorage cache on a cold mount,
    // but mark it ancient so a fresh fetch fires immediately.
    initialData: () => {
      const p = loadQueueCache<any[]>('morph-cache-drafts', []);
      const s = loadQueueCache<any[]>('morph-cache-scheduled', []);
      return (p.length || s.length) ? { pending: p, scheduled: s } : undefined;
    },
    initialDataUpdatedAt: 0,
  });

  // Persist every successful payload so the next cold mount paints from cache.
  useEffect(() => {
    if (data) { saveQueueCache('morph-cache-drafts', data.pending); saveQueueCache('morph-cache-scheduled', data.scheduled); }
  }, [data]);

  // Apply the acted-id tombstones on top of whatever the query holds. Recomputed
  // when `data` changes (each poll), mirroring the old per-fetch filterActed.
  const pending = useMemo(() => {
    const now = Date.now();
    for (const [id, ts] of actedIds.current) { if (now - ts > 30_000) actedIds.current.delete(id); }
    return (data?.pending || []).filter((d: any) => !actedIds.current.has(d.id));
  }, [data]);
  // Newest-first by scheduled_for; useMemo keeps a stable ref when data is
  // unchanged (no per-render churn → no flash). Cards keyed by id reconcile in place.
  const scheduled = useMemo(() => sortByTimeDesc(data?.scheduled || [], 'scheduled_for'), [data]);
  const loading = isLoading; // first-load only (initialData makes this false when cache exists)

  const fetchPosted = async () => {
    setPostedLoading(true);
    try {
      const res = await fetch('/v1/posted', { headers: { Authorization: `Bearer ${queueAuth()}` } });
      if (res.ok) { const d = await res.json(); setPostedItems(sortByTimeDesc(d.posted || [], 'published_at')); }
    } catch {} finally { setPostedLoading(false); }
  };
  useGuardedPoll(() => { refetch(); }, 10000, 'drafts'); // poll, but pause while the user is typing a reject reason
  useVisibilityRefetch(() => { refetch(); }); // refetch on PWA foreground resume (no stale data)
  const updatedAgo = useUpdatedAgo(dataUpdatedAt || null);
  const ptr = usePullToRefresh(scrollRef, async () => { await refetch(); });
  const { atBottom, onScroll, scrollToBottom } = useAtBottom(scrollRef, [pending.length, scheduled.length, postedOpen, postedItems.length]);
  useEffect(() => {
    if (!postedOpen) return;
    fetchPosted();
    const t = setInterval(() => { if (!isUserEditing()) fetchPosted(); }, 10000);
    return () => clearInterval(t);
  }, [postedOpen]);

  // Post an approve/reject. Reject = "rewrite, not kill" (feedback_reject_means_rewrite):
  // the reason rides in the POST body; the relay forwards it to content_pm, which
  // (for blog) appends it as a negative sample + resets the editorial slot.
  // Callbacks are useCallback-stable so the memoized DraftCards don't re-render.
  const runAction = useCallback(async (id: string, action: 'approve' | 'reject', reason?: string) => {
    if (actedIds.current.has(id)) return; // ignore double-taps while a request is in flight
    // Optimistic: tombstone + drop from the cached list IMMEDIATELY so the card
    // doesn't reappear when the background poll returns stale data.
    actedIds.current.set(id, Date.now());
    qc.setQueryData(['drafts'], (old: any) => old ? { ...old, pending: (old.pending || []).filter((d: any) => d.id !== id) } : old);
    setActionLoading(id);
    try {
      const res = await fetch(`/v1/drafts/${encodeURIComponent(id)}/${action}`, {
        method: 'POST', headers: { Authorization: `Bearer ${queueAuth()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(reason !== undefined ? { reason } : {}),
      });
      if (!res.ok) {
        actedIds.current.delete(id); // roll back so the user can retry / see the item
        console.warn(`draft ${action} returned ${res.status}`);
      }
    } catch (e) {
      actedIds.current.delete(id);
      console.warn('draft action failed:', e);
    }
    setActionLoading(null);
    refetch(); // refresh scheduled list so a newly-approved item appears below
  }, [qc, refetch]);

  const handleApprove = useCallback((id: string) => runAction(id, 'approve'), [runAction]);
  // Reject opens an inline, mobile-friendly reason box (replaces window.prompt,
  // which was unreliable / often never appeared on iOS). Submit sends the typed
  // reason; "Skip" rejects with a generic marker; Cancel leaves the card intact.
  const submitReject = useCallback((id: string, reason: string) => {
    setRejectingId(null);
    setRejectText('');
    runAction(id, 'reject', reason.trim() || 'user_rejected');
  }, [runAction]);
  const openReject = useCallback((id: string) => { setRejectingId(id); setRejectText(''); }, []);
  const cancelReject = useCallback(() => { setRejectingId(null); setRejectText(''); }, []);
  const skipReject = useCallback((id: string) => submitReject(id, ''), [submitReject]);

  // Shared content (header + cards). Rendered either inside this tab's own
  // scroller (standalone) or in plain flow inside the unified Inbox scroller
  // (embedded). All data hooks / cards / closed-loop actions are identical either
  // way — only the scroll wrapper differs.
  const inner = (
    <>
      {!embedded && <PullIndicator pull={ptr.pull} refreshing={ptr.refreshing} />}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <span style={{ color: 'var(--text-primary)', fontSize: embedded ? 15 : 18, fontWeight: 600 }}>Drafts ({pending.length}) · Scheduled ({scheduled.length})</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {updatedAgo && <span data-testid="last-updated" style={{ color: 'var(--text-tertiary)', fontSize: 11 }}>{updatedAgo}</span>}
          <button onClick={() => refetch()} style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', fontSize: 13 }}>Refresh</button>
        </div>
      </div>

      {/* Pending drafts — Approve / Reject buttons */}
      {loading ? (
        <div style={{ color: 'var(--text-tertiary)', textAlign: 'center', marginTop: 40 }}>Loading...</div>
      ) : pending.length === 0 ? (
        <div style={{ color: 'var(--text-tertiary)', textAlign: 'center', marginTop: 24, marginBottom: 16, fontSize: 13 }}>No pending drafts</div>
      ) : pending.map((d: any) => (
        <DraftCard
          key={d.id}
          d={d}
          isRejecting={rejectingId === d.id}
          rejectText={rejectingId === d.id ? rejectText : ''}
          isActing={actionLoading === d.id}
          onApprove={handleApprove}
          onRejectOpen={openReject}
          onRejectChange={setRejectText}
          onRejectSubmit={submitReject}
          onRejectSkip={skipReject}
          onRejectCancel={cancelReject}
          pinField={pinField}
        />
      ))}

      {/* Scheduled — read-only, awaiting cron */}
      {scheduled.length > 0 && (
        <div data-section="scheduled" style={{ marginTop: 16 }}>
          <div style={{ color: 'var(--text-secondary)', fontSize: 12, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 8 }}>Scheduled</div>
          {scheduled.map(d => (
            <div key={d.id} data-item-id={d.id} data-status="scheduled" style={{ ...queueCardStyle, opacity: 0.85 }}>
              <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <ChannelLogo channel={d.channel} />
                <QueuePill>{d.channel}</QueuePill>
                {d.target_author && <QueuePill>→ {d.target_author}</QueuePill>}
              </div>
              <div style={{ color: 'var(--text-primary)', fontSize: 14, lineHeight: 1.4, marginBottom: 10, fontWeight: 500 }}>{d.title}</div>
              {d.angle && (
                <div style={{ color: 'var(--text-secondary)', fontSize: 12, fontStyle: 'italic', marginBottom: 10, lineHeight: 1.4 }}>
                  angle: {d.angle}
                </div>
              )}
              <DraftBody body={d.body} channel={d.channel} />
              <div style={{ color: 'var(--text-tertiary)', fontSize: 11 }}>
                {d.id} · firing at {(d.scheduled_for || '').slice(0, 16).replace('T', ' ')}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ─── Collapsible Posted section ─── */}
      <div data-section="posted-collapsible" style={{ marginTop: 24, borderTop: '1px solid var(--border-input)', paddingTop: 12 }}>
        <button
          data-toggle="posted"
          aria-expanded={postedOpen}
          onClick={() => setPostedOpen(o => !o)}
          style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'transparent', border: 'none', color: 'var(--text-primary)', cursor: 'pointer', padding: '8px 0', fontSize: 16, fontWeight: 600 }}
        >
          <span>Posted{postedOpen ? ` (${postedItems.length})` : ''}</span>
          <span style={{ color: 'var(--text-secondary)', fontSize: 14 }}>{postedOpen ? '▾' : '▸'}</span>
        </button>
        {postedOpen && (
          <div data-region="posted-list" style={{ marginTop: 8 }}>
            {postedLoading ? (
              <div style={{ color: 'var(--text-tertiary)', textAlign: 'center', padding: 16 }}>Loading...</div>
            ) : postedItems.length === 0 ? (
              <div style={{ color: 'var(--text-tertiary)', textAlign: 'center', padding: 16 }}>No posts yet</div>
            ) : postedItems.map(d => {
              const url = d.tweet_url || (d.channel_meta && d.channel_meta.url) || '';
              return (
                <div key={d.id} data-item-id={d.id} data-status="published" style={queueCardStyle}>
                  <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
                    <QueuePill>{d.channel}</QueuePill>
                    {d.target_author && <QueuePill>→ {d.target_author}</QueuePill>}
                  </div>
                  <div style={{ color: 'var(--text-primary)', fontSize: 14, lineHeight: 1.4, marginBottom: 10, fontWeight: 500 }}>{d.title}</div>
                  {d.angle && (
                    <div style={{ color: 'var(--text-secondary)', fontSize: 12, fontStyle: 'italic', marginBottom: 10, lineHeight: 1.4 }}>
                      angle: {d.angle}
                    </div>
                  )}
                  <DraftBody body={d.body} channel={d.channel} />
                  <div style={{ color: 'var(--text-tertiary)', fontSize: 11, marginBottom: 8 }}>
                    {d.id} · posted {(d.published_at || '').slice(0, 16).replace('T', ' ')}
                  </div>
                  {url && <a data-tweet-url={url} href={url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--text-secondary)', fontSize: 12, wordBreak: 'break-all', textDecoration: 'underline' }}>{url}</a>}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );

  if (embedded) return <div data-tab="drafts" data-embedded="1">{inner}</div>;
  return (
    <div style={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div ref={scrollRef} onScroll={onScroll} {...ptr.handlers} data-tab="drafts" style={{
        flex: 1, overflow: 'auto', padding: '16px 12px',
        paddingTop: 'max(48px, env(safe-area-inset-top, 48px))',
        // Keyboard-open: reserve scroll room below so the browser's native
        // scrollIntoView({block:'center'}) can lift a bottom reject box above the
        // keyboard (centering a near-bottom field needs empty space beneath it).
        paddingBottom: keyboardOpen ? '55vh' : 'max(16px, env(safe-area-inset-bottom, 16px))',
        WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain',
      }}>
        {inner}
      </div>
      <JumpToBottomPill visible={!atBottom} onClick={scrollToBottom} />
    </div>
  );
}

function ScheduleTab() {
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [postedOpen, setPostedOpen] = useState(false);
  const [postedItems, setPostedItems] = useState<any[]>([]);
  const [postedLoading, setPostedLoading] = useState(false);

  const fetchItems = async () => {
    setLoading(true);
    try {
      const res = await fetch('/v1/schedule', { headers: { Authorization: `Bearer ${queueAuth()}` } });
      if (res.ok) { const d = await res.json(); setItems(sortByTimeDesc(d.scheduled || [], 'scheduled_for')); }
    } catch {} finally { setLoading(false); }
  };
  const fetchPosted = async () => {
    setPostedLoading(true);
    try {
      const res = await fetch('/v1/posted', { headers: { Authorization: `Bearer ${queueAuth()}` } });
      if (res.ok) { const d = await res.json(); setPostedItems(sortByTimeDesc(d.posted || [], 'published_at')); }
    } catch {} finally { setPostedLoading(false); }
  };
  useGuardedPoll(fetchItems, 10000); // pause polling while the user is typing
  useEffect(() => {
    if (!postedOpen) return;
    fetchPosted();
    const t = setInterval(() => { if (!isUserEditing()) fetchPosted(); }, 10000);
    return () => clearInterval(t);
  }, [postedOpen]);

  return (
    <div data-tab="schedule" style={{ flex: 1, overflow: 'auto', padding: '16px 12px', paddingTop: 'max(48px, env(safe-area-inset-top, 48px))', WebkitOverflowScrolling: 'touch' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <span style={{ color: 'var(--text-primary)', fontSize: 18, fontWeight: 600 }}>Schedule ({items.length})</span>
        <button onClick={fetchItems} style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', fontSize: 13 }}>Refresh</button>
      </div>
      {loading ? (
        <div style={{ color: 'var(--text-tertiary)', textAlign: 'center', marginTop: 40 }}>Loading...</div>
      ) : items.length === 0 ? (
        <div style={{ color: 'var(--text-tertiary)', textAlign: 'center', marginTop: 40 }}>No scheduled items</div>
      ) : items.map(d => (
        <div key={d.id} data-item-id={d.id} style={queueCardStyle}>
          <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
            <QueuePill>{d.channel}</QueuePill>
          </div>
          <div style={{ color: 'var(--text-primary)', fontSize: 14, lineHeight: 1.4, marginBottom: 10, fontWeight: 500 }}>{d.title}</div>
          <div style={{ color: 'var(--text-tertiary)', fontSize: 11 }}>
            {d.id} · firing at {(d.scheduled_for || '').slice(0, 16).replace('T', ' ')}
          </div>
        </div>
      ))}

      {/* ─── Collapsible Posted section (folded inside Schedule tab) ─── */}
      <div data-section="posted-collapsible" style={{ marginTop: 24, borderTop: '1px solid var(--border-input)', paddingTop: 12 }}>
        <button
          data-toggle="posted"
          aria-expanded={postedOpen}
          onClick={() => setPostedOpen(o => !o)}
          style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'transparent', border: 'none', color: 'var(--text-primary)', cursor: 'pointer', padding: '8px 0', fontSize: 16, fontWeight: 600 }}
        >
          <span>Posted{postedOpen ? ` (${postedItems.length})` : ''}</span>
          <span style={{ color: 'var(--text-secondary)', fontSize: 14 }}>{postedOpen ? '▾' : '▸'}</span>
        </button>
        {postedOpen && (
          <div data-region="posted-list" style={{ marginTop: 8 }}>
            {postedLoading ? (
              <div style={{ color: 'var(--text-tertiary)', textAlign: 'center', padding: 16 }}>Loading...</div>
            ) : postedItems.length === 0 ? (
              <div style={{ color: 'var(--text-tertiary)', textAlign: 'center', padding: 16 }}>No posts yet</div>
            ) : postedItems.map(d => {
              const url = d.tweet_url || (d.channel_meta && d.channel_meta.url) || '';
              return (
                <div key={d.id} data-item-id={d.id} style={queueCardStyle}>
                  <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
                    <QueuePill>{d.channel}</QueuePill>
                  </div>
                  <div style={{ color: 'var(--text-primary)', fontSize: 14, lineHeight: 1.4, marginBottom: 10, fontWeight: 500 }}>{d.title}</div>
                  <div style={{ color: 'var(--text-tertiary)', fontSize: 11, marginBottom: 8 }}>
                    {d.id} · posted {(d.published_at || '').slice(0, 16).replace('T', ' ')}
                  </div>
                  {url && <a data-tweet-url={url} href={url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--text-secondary)', fontSize: 12, wordBreak: 'break-all', textDecoration: 'underline' }}>{url}</a>}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function PostedTab() {
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  const fetchItems = async () => {
    setLoading(true);
    try {
      const res = await fetch('/v1/posted', { headers: { Authorization: `Bearer ${queueAuth()}` } });
      if (res.ok) { const d = await res.json(); setItems(d.posted || []); }
    } catch {} finally { setLoading(false); }
  };
  useGuardedPoll(fetchItems, 10000); // pause polling while the user is typing

  return (
    <div data-tab="posted" style={{ flex: 1, overflow: 'auto', padding: '16px 12px', paddingTop: 'max(48px, env(safe-area-inset-top, 48px))', WebkitOverflowScrolling: 'touch' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <span style={{ color: 'var(--text-primary)', fontSize: 18, fontWeight: 600 }}>Posted ({items.length})</span>
        <button onClick={fetchItems} style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', fontSize: 13 }}>Refresh</button>
      </div>
      {loading ? (
        <div style={{ color: 'var(--text-tertiary)', textAlign: 'center', marginTop: 40 }}>Loading...</div>
      ) : items.length === 0 ? (
        <div style={{ color: 'var(--text-tertiary)', textAlign: 'center', marginTop: 40 }}>No posts yet</div>
      ) : items.map(d => {
        const url = d.tweet_url || (d.channel_meta && d.channel_meta.url) || '';
        return (
          <div key={d.id} data-item-id={d.id} style={queueCardStyle}>
            <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
              <QueuePill>{d.channel}</QueuePill>
            </div>
            <div style={{ color: 'var(--text-primary)', fontSize: 14, lineHeight: 1.4, marginBottom: 10, fontWeight: 500 }}>{d.title}</div>
            <div style={{ color: 'var(--text-tertiary)', fontSize: 11, marginBottom: 8 }}>
              {d.id} · posted {(d.published_at || '').slice(0, 16).replace('T', ' ')}
            </div>
            {url && <a data-tweet-url={url} href={url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--text-secondary)', fontSize: 12, wordBreak: 'break-all', textDecoration: 'underline' }}>{url}</a>}
          </div>
        );
      })}
    </div>
  );
}

// ─── Asks Tab ───
// Morph-native surface for Nerve's blocking questions (replaces the retired
// `nerve user-ask add` CLI). Reads pending asks from nerve/state/user_asks.json
// via the relay; a Reply writes the answer + flips status=done, and Nerve
// receives `[ASK RESOLVED <id>]` via the existing ask_poller fast-path.
// Memoized ask card. Same rationale as DraftCard: with structuralSharing an
// unchanged ask keeps its reference across polls, so only the card whose answer
// the user is typing (its `answer` prop changes) or whose reply is in flight
// re-renders. Background polls that return identical asks re-render nothing.
const AskCard = React.memo(function AskCard({
  a, answer, isReplying, onAnswerChange, onReply, onFieldFocus,
}: {
  a: any; answer: string; isReplying: boolean;
  onAnswerChange: (id: string, text: string) => void;
  onReply: (id: string) => void;
  onFieldFocus: (e: React.FocusEvent<HTMLElement>) => void;
}) {
  return (
    <div data-item-id={a.id} data-status="pending" style={queueCardStyle}>
      {a.tag && (
        <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
          <QueuePill>{a.tag}</QueuePill>
        </div>
      )}
      <div style={{ color: 'var(--text-primary)', fontSize: 14, lineHeight: 1.4, marginBottom: a.detail ? 8 : 10, fontWeight: 500 }}>{a.title}</div>
      {a.detail && (
        <div style={{ color: 'var(--text-secondary)', fontSize: 13, lineHeight: 1.5, marginBottom: 10, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{a.detail}</div>
      )}
      <div style={{ color: 'var(--text-tertiary)', fontSize: 11, marginBottom: 10 }}>
        {a.id} · asked {(a.ts_created || '').slice(0, 16).replace('T', ' ')}
      </div>
      <textarea
        data-field="answer"
        value={answer}
        onChange={e => onAnswerChange(a.id, e.target.value)}
        onFocus={(e) => { clientLog('field_focus', { tab: 'asks', id: a.id, scrollTop: e.currentTarget.closest('[data-tab]')?.scrollTop }); onFieldFocus(e); }}
        onBlur={(e) => clientLog('field_blur', { tab: 'asks', id: a.id, len: (e.currentTarget.value || '').length })}
        placeholder="Type your answer…"
        rows={3}
        style={{
          // resize:none — on mobile a draggable resize handle just causes
          // accidental layout jumps; the field is anchored in its card.
          width: '100%', boxSizing: 'border-box', resize: 'none', display: 'block',
          backgroundColor: 'var(--bg-input)', color: 'var(--text-primary)',
          border: '1px solid var(--border-input)', borderRadius: 8,
          padding: '10px 12px', marginBottom: 10, fontSize: 16, lineHeight: 1.5,
          fontFamily: 'inherit',
          // 16px font-size stops iOS Safari from zooming on focus (a major
          // source of the "drift" — zoom shifts the whole layout). Keep the
          // field anchored so the card doesn't get pushed around.
          scrollMarginBottom: '45vh', scrollMarginTop: '64px',
        }}
      />
      <button
        data-action="reply"
        onClick={() => onReply(a.id)}
        disabled={isReplying || !answer.trim()}
        style={{ ...queueBtnBase, opacity: answer.trim() ? 1 : 0.5 }}
      >
        {isReplying ? '...' : 'Reply'}
      </button>
    </div>
  );
});

// queryFn for /v1/asks. Throws on a hard failure so TanStack keeps last-good.
async function fetchAsksList(): Promise<any[]> {
  const res = await fetch('/v1/asks', { headers: { Authorization: `Bearer ${queueAuth()}` } });
  if (!res.ok) throw new Error(`asks ${res.status}`);
  const d = await res.json();
  return d.asks || [];
}

function AsksTab({ keyboardOpen, embedded }: { keyboardOpen?: boolean; embedded?: boolean }) {
  const qc = useQueryClient();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [replyLoading, setReplyLoading] = useState<string | null>(null);
  // Tombstone replied asks immediately so they don't flicker back on the
  // next poll before the relay write propagates (mirrors DraftsTab).
  const repliedIds = useRef<Map<string, number>>(new Map());

  // iOS keyboard: pin the focused answer field stably above the keyboard via the
  // visualViewport API (replaces the old delayed scrollIntoView, which drifted).
  const onFieldFocus = useKeyboardPin();

  const { data, isLoading, dataUpdatedAt, refetch } = useQuery({
    queryKey: ['asks'],
    queryFn: fetchAsksList,
    refetchInterval: false, // driven by useGuardedPoll (pauses while typing)
    placeholderData: keepPreviousData,
    initialData: () => {
      const cached = loadQueueCache<any[]>('morph-cache-asks', []);
      return cached.length ? cached : undefined;
    },
    initialDataUpdatedAt: 0,
  });
  useEffect(() => { if (data) saveQueueCache('morph-cache-asks', data); }, [data]);

  const asks = useMemo(() => {
    const now = Date.now();
    for (const [id, ts] of repliedIds.current) { if (now - ts > 30_000) repliedIds.current.delete(id); }
    return (data || []).filter((a: any) => !repliedIds.current.has(a.id));
  }, [data]);
  const loading = isLoading;

  useGuardedPoll(() => { refetch(); }, 10000, 'asks'); // poll, but pause while the user is typing a reply
  useVisibilityRefetch(() => { refetch(); }); // refetch on PWA foreground resume (no stale data)
  const updatedAgo = useUpdatedAgo(dataUpdatedAt || null);
  const ptr = usePullToRefresh(scrollRef, async () => { await refetch(); });
  const { atBottom, onScroll, scrollToBottom } = useAtBottom(scrollRef, [asks.length]);

  // Mirror the answer drafts into a ref so handleReply can read the latest text
  // without depending on `drafts` (which would re-create the callback on every
  // keystroke and re-render every memoized AskCard).
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;

  const onAnswerChange = useCallback((id: string, text: string) => {
    setDrafts(d => ({ ...d, [id]: text }));
  }, []);

  const handleReply = useCallback(async (id: string) => {
    const text = (draftsRef.current[id] || '').trim();
    if (!text || repliedIds.current.has(id)) return;
    repliedIds.current.set(id, Date.now());
    qc.setQueryData(['asks'], (old: any[] | undefined) => (old || []).filter(x => x.id !== id));
    setReplyLoading(id);
    try {
      const res = await fetch(`/v1/asks/${encodeURIComponent(id)}/reply`, {
        method: 'POST', headers: { Authorization: `Bearer ${queueAuth()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer: text }),
      });
      if (!res.ok) {
        repliedIds.current.delete(id);
        console.warn(`ask reply returned ${res.status}`);
        refetch();
      } else {
        setDrafts(d => { const n = { ...d }; delete n[id]; return n; });
      }
    } catch (e) {
      repliedIds.current.delete(id);
      console.warn('ask reply failed:', e);
      refetch();
    }
    setReplyLoading(null);
  }, [qc, refetch]);

  const inner = (
    <>
      {!embedded && <PullIndicator pull={ptr.pull} refreshing={ptr.refreshing} />}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <span style={{ color: 'var(--text-primary)', fontSize: embedded ? 15 : 18, fontWeight: 600 }}>Asks ({asks.length})</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {updatedAgo && <span data-testid="last-updated" style={{ color: 'var(--text-tertiary)', fontSize: 11 }}>{updatedAgo}</span>}
          <button onClick={() => refetch()} style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', fontSize: 13 }}>Refresh</button>
        </div>
      </div>
      {loading ? (
        <div style={{ color: 'var(--text-tertiary)', textAlign: 'center', marginTop: 40 }}>Loading...</div>
      ) : asks.length === 0 ? (
        <div style={{ color: 'var(--text-tertiary)', textAlign: 'center', marginTop: 40 }}>No pending asks</div>
      ) : asks.map((a: any) => (
        <AskCard
          key={a.id}
          a={a}
          answer={drafts[a.id] || ''}
          isReplying={replyLoading === a.id}
          onAnswerChange={onAnswerChange}
          onReply={handleReply}
          onFieldFocus={onFieldFocus}
        />
      ))}
    </>
  );

  if (embedded) return <div data-tab="asks" data-embedded="1">{inner}</div>;
  return (
    <div style={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div ref={scrollRef} onScroll={onScroll} {...ptr.handlers} data-tab="asks" style={{
        flex: 1, overflow: 'auto', padding: '16px 12px',
        paddingTop: 'max(48px, env(safe-area-inset-top, 48px))',
        // Keyboard-open: reserve scroll room below so the browser's native
        // scrollIntoView({block:'center'}) can lift a bottom answer field above the
        // keyboard. No padding-bottom transition (the animated reflow used to make
        // cards visibly "run around") — just static room.
        paddingBottom: keyboardOpen ? 'calc(55vh + env(safe-area-inset-bottom, 0px))' : 'max(16px, env(safe-area-inset-bottom, 16px))',
        WebkitOverflowScrolling: 'touch',
        overscrollBehavior: 'contain',
      }}>
        {inner}
      </div>
      <JumpToBottomPill visible={!atBottom} onClick={scrollToBottom} />
    </div>
  );
}

// ─── Unified Inbox — Asks + Drafts in one entry/list ───
// Asks (Nerve→user questions) and Drafts (content approvals) are, to the user,
// the same thing: "stuff waiting for my review + response". Merged into one tab
// + one scroller. Each item keeps its own actions via the EMBEDDED tabs (ask →
// answer box, draft → Approve/Reject); the two data sources stay independent and
// work exactly as before. The single scroller carries the keyboard reveal padding
// (same pattern as the standalone tabs — locked keyboard behavior unchanged).
function InboxTab({ keyboardOpen }: { keyboardOpen?: boolean }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={scrollRef} data-tab="inbox" style={{
      flex: 1, overflow: 'auto', padding: '16px 12px',
      paddingTop: 'max(48px, env(safe-area-inset-top, 48px))',
      paddingBottom: keyboardOpen ? 'calc(55vh + env(safe-area-inset-bottom, 0px))' : 'max(16px, env(safe-area-inset-bottom, 16px))',
      WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain',
    }}>
      <div style={{ color: 'var(--text-primary)', fontSize: 18, fontWeight: 600, marginBottom: 14 }}>Inbox</div>
      <AsksTab embedded keyboardOpen={keyboardOpen} />
      <div style={{ height: 1, backgroundColor: 'var(--border)', margin: '20px 0' }} />
      <DraftsTab embedded keyboardOpen={keyboardOpen} />
    </div>
  );
}

// Merged unread count for the Inbox tab badge = pending asks + pending drafts.
// Reads the localStorage caches the two tabs already persist (no extra fetch);
// refreshes on a light tick so the badge stays roughly live.
function useInboxUnread(): number {
  const calc = () => {
    try { return loadQueueCache<any[]>('morph-cache-asks', []).length + loadQueueCache<any[]>('morph-cache-drafts', []).length; }
    catch { return 0; }
  };
  const [n, setN] = useState(calc);
  useEffect(() => {
    const t = window.setInterval(() => setN(calc()), 5000);
    return () => clearInterval(t);
  }, []);
  return n;
}

// ─── Tab Bar ───
const tabs = [{ id: 'canvas', label: 'Canvas' }, { id: 'inbox', label: 'Inbox' }, { id: 'config', label: 'Config' }];
function TabBar({ tab, onTab, disabled, kbHidden }: { tab: string; onTab: (t: string) => void; disabled?: boolean; kbHidden?: boolean }) {
  // NAV (2026-05-31 v4). Every POSITION-based pin is confirmed DEAD on this iOS:
  // real kb_geom showed it shrinks window.innerHeight 912→498 on keyboard AND
  // clamps `position:fixed` elements to that shrunk 498 viewport, so
  // `top:calc(--real-h − h)` (v3) still rendered the bar at the visible bottom =
  // lifted (gap=414). There is nothing CSS-positionable that iOS won't clamp.
  // So when the keyboard is up we simply HIDE the in-flow bar (`display:none`):
  // nothing to lift/clamp, and "hidden while typing" fully satisfies the ask
  // ("绝不浮在键盘上方,键盘盖住它即可"). Restored on keyboard close. The verdict
  // harness counts hidden-during-kbUp as PINNED.
  const inboxUnread = useInboxUnread();
  return (
    <div data-testid="tab-bar" data-kbhidden={kbHidden ? '1' : '0'} style={{ display: kbHidden ? 'none' : 'flex', borderTop: '1px solid var(--border-strong)', paddingBottom: 'max(4px, env(safe-area-inset-bottom))', flexShrink: 0, position: 'relative', backgroundColor: 'var(--bg-primary)', opacity: disabled ? 0.3 : 1, pointerEvents: disabled ? 'none' : 'auto' }}>
      {/* Sliding indicator */}
      {!disabled && <motion.div
        layoutId="tab-indicator"
        style={{
          position: 'absolute', top: 0, height: 2, width: `${100 / tabs.length}%`, backgroundColor: 'var(--text-primary)', borderRadius: 1,
        }}
        animate={{ x: `${tabs.findIndex(t => t.id === tab) * 100}%` }}
        transition={{ type: 'spring', stiffness: 500, damping: 35 }}
      />}
      {tabs.map(t => (
        <motion.button key={t.id} tabIndex={-1} onClick={() => onTab(t.id)}
          whileTap={disabled ? undefined : { scale: 0.92 }}
          style={{
            flex: 1, padding: '8px 0 4px', border: 'none', cursor: disabled ? 'default' : 'pointer', backgroundColor: 'transparent',
            color: disabled ? 'var(--text-tertiary)' : (tab === t.id ? 'var(--text-primary)' : 'var(--text-tertiary)'), display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2,
            transition: 'color 0.2s',
          }}>
          <span style={{ display: 'flex', position: 'relative' }}>
            {t.id === 'canvas' ? (
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M3 9h18M9 3v18"/></svg>
            ) : t.id === 'inbox' ? (
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11L2 12v6a2 2 0 002 2h16a2 2 0 002-2v-6l-3.45-6.89A2 2 0 0016.76 4H7.24a2 2 0 00-1.79 1.11z"/></svg>
            ) : (
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12.22 2h-.44a2 2 0 00-2 2v.18a2 2 0 01-1 1.73l-.43.25a2 2 0 01-2 0l-.15-.08a2 2 0 00-2.73.73l-.22.38a2 2 0 00.73 2.73l.15.1a2 2 0 011 1.72v.51a2 2 0 01-1 1.74l-.15.09a2 2 0 00-.73 2.73l.22.38a2 2 0 002.73.73l.15-.08a2 2 0 012 0l.43.25a2 2 0 011 1.73V20a2 2 0 002 2h.44a2 2 0 002-2v-.18a2 2 0 011-1.73l.43-.25a2 2 0 012 0l.15.08a2 2 0 002.73-.73l.22-.39a2 2 0 00-.73-2.73l-.15-.08a2 2 0 01-1-1.74v-.5a2 2 0 011-1.74l.15-.09a2 2 0 00.73-2.73l-.22-.38a2 2 0 00-2.73-.73l-.15.08a2 2 0 01-2 0l-.43-.25a2 2 0 01-1-1.73V4a2 2 0 00-2-2z"/><circle cx="12" cy="12" r="3"/></svg>
            )}
            {t.id === 'inbox' && inboxUnread > 0 && !disabled && (
              <span data-testid="inbox-badge" style={{
                position: 'absolute', top: -5, right: -10, minWidth: 16, height: 16, padding: '0 4px',
                borderRadius: 8, backgroundColor: 'var(--accent)', color: 'var(--text-primary)',
                fontSize: 9, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontFamily: 'inherit', lineHeight: 1,
              }}>{inboxUnread > 99 ? '99+' : inboxUnread}</span>
            )}
          </span>
          <span style={{ fontSize: 10 }}>{t.label}</span>
        </motion.button>
      ))}
    </div>
  );
}

// ─── Nerve Board live panel (1:1 mirror of `nerve board export`) ───
// Fed by the relay's SWR /v2/claude/board endpoint. Renders the board rows
// faithfully (health · status · priority · goal · id · age · phase → next),
// adapted for the narrow phone screen. Colors come from design tokens only —
// no hardcoded brand/health hex. Live updates reuse the drafts-flash fix: the
// poll NEVER flips a loading flag, and rows are keyed by id, so React updates
// them in place — no remount, no blank, no flash.
const _boardHealthColor = (h?: string) =>
  h === 'red' ? 'var(--danger)' : h === 'yellow' ? 'var(--warning)' : 'var(--success)';
const _boardHealthRank = (h?: string) => (h === 'red' ? 0 : h === 'yellow' ? 1 : 2);
const _boardStatusMark = (s?: string) =>
  ({ active: 'A', stalled: 'S', sunset: '×', archived: '×', killed: '×', paused: 'P' } as Record<string, string>)[s || ''] ||
  (s ? s[0].toUpperCase() : '?');
const _boardGoalGlyph = (g?: string) =>
  ({ fame: 'F', wealth: '$', xp: 'X', meta: '·' } as Record<string, string>)[g || ''] || '?';
function _boardAge(iso?: string | null): string {
  if (!iso) return '?';
  const t = Date.parse(iso);
  if (isNaN(t)) return '?';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

// queryFn for the board panel — throws on failure so TanStack Query keeps the
// last good `data` (board never blanks). The relay also serves last-good, so a
// transient export hiccup is doubly invisible.
async function fetchBoardSnapshot(): Promise<any> {
  const res = await fetch('/v2/claude/board', { headers: { Authorization: `Bearer ${queueAuth()}` } });
  if (!res.ok) throw new Error(`board ${res.status}`);
  const json = await res.json();
  if (!json || !json.rows) throw new Error('board: no rows');
  return json;
}

function BoardPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const CACHE_KEY = 'morph-board-cache';
  // SAME no-flash SWR the Drafts/Asks tabs use (tanstack-no-flash): useQuery +
  // placeholderData:keepPreviousData + last-good data on a failed/empty refetch
  // → a populated board NEVER blanks. initialData paints instantly from the
  // localStorage cache on a cold open; isLoading (first paint only) drives the
  // spinner, the background poll shows nothing. Rows are keyed by id so React
  // updates them in place — no remount, no hard refresh.
  const { data, isLoading, dataUpdatedAt } = useQuery({
    queryKey: ['board'],
    queryFn: fetchBoardSnapshot,
    enabled: open,                       // only fetch/poll while the panel is open
    refetchInterval: open ? 4000 : false, // matches the relay snapshot TTL
    placeholderData: keepPreviousData,
    initialData: () => loadQueueCache<any>(CACHE_KEY, undefined as any) || undefined,
    initialDataUpdatedAt: 0,
  });

  // Persist each good payload so the next cold open paints from cache.
  useEffect(() => { if (data) saveQueueCache(CACHE_KEY, data); }, [data]);

  const agoLabel = useUpdatedAgo(dataUpdatedAt || null);
  if (!open) return null;

  const loading = isLoading;
  const rows: any[] = data && data.rows ? Object.values(data.rows) : [];
  rows.sort(
    (a, b) =>
      _boardHealthRank(a.health) - _boardHealthRank(b.health) ||
      (a.priority ?? 9) - (b.priority ?? 9) ||
      String(a.id).localeCompare(String(b.id))
  );

  return (
    <div
      data-testid="board-panel"
      onClick={onClose}
      style={{ position: 'absolute', inset: 0, zIndex: 60, backgroundColor: 'rgba(0,0,0,0.7)', display: 'flex', flexDirection: 'column' }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          margin: 'auto 10px', maxHeight: '82vh', width: 'calc(100% - 20px)',
          backgroundColor: 'var(--bg-primary)', borderRadius: 12, border: '1px solid var(--border)',
          overflow: 'hidden', display: 'flex', flexDirection: 'column',
        }}
      >
        <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          <span style={{ color: 'var(--text-primary)', fontSize: 14, fontWeight: 600 }}>Nerve Board</span>
          <span style={{ color: 'var(--text-tertiary)', fontSize: 11, fontFamily: 'Menlo, monospace' }}>{rows.length} rows</span>
          <span style={{ color: 'var(--text-tertiary)', fontSize: 10, marginLeft: 'auto' }}>{agoLabel}</span>
          <button
            onClick={onClose}
            style={{ background: 'none', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-secondary)', fontSize: 12, padding: '2px 8px', cursor: 'pointer' }}
          >✕</button>
        </div>
        <div style={{ overflow: 'auto', flex: 1, WebkitOverflowScrolling: 'touch' as any }}>
          {loading && rows.length === 0 ? (
            <div data-testid="board-loading" style={{ color: 'var(--text-tertiary)', textAlign: 'center', padding: 24, fontSize: 13 }}>Loading board…</div>
          ) : rows.length === 0 ? (
            <div style={{ color: 'var(--text-tertiary)', textAlign: 'center', padding: 24, fontSize: 13 }}>No rows</div>
          ) : (
            rows.map((r) => (
              <div
                key={r.id}
                data-testid="board-row"
                data-row-id={r.id}
                style={{ display: 'flex', alignItems: 'flex-start', gap: 8, padding: '9px 14px', borderBottom: '1px solid var(--border)' }}
              >
                <span style={{ width: 8, height: 8, borderRadius: '50%', backgroundColor: _boardHealthColor(r.health), flexShrink: 0, marginTop: 5 }} />
                <span style={{ fontFamily: 'Menlo, monospace', fontSize: 10, color: 'var(--text-tertiary)', flexShrink: 0, marginTop: 2 }}>
                  {`[${_boardStatusMark(r.status)}${r.priority ?? '?'}${_boardGoalGlyph(r.goal)}]`}
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
                    <span style={{ color: 'var(--text-primary)', fontSize: 13, fontWeight: 600, fontFamily: 'Menlo, monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.id}</span>
                    <span style={{ color: 'var(--text-tertiary)', fontSize: 10, flexShrink: 0, marginLeft: 'auto' }}>{_boardAge(r.last_activity_at)}</span>
                  </div>
                  {(r.phase || r.next_action) && (
                    <div style={{ color: 'var(--text-secondary)', fontSize: 11, marginTop: 2, lineHeight: 1.35, wordBreak: 'break-word' }}>
                      {r.phase ? <span>{r.phase}</span> : null}
                      {r.next_action ? <span style={{ color: 'var(--text-tertiary)' }}>{r.phase ? ' → ' : '→ '}{r.next_action}</span> : null}
                    </div>
                  )}
                  {r.blocker && <div style={{ color: 'var(--danger)', fontSize: 11, marginTop: 2 }}>⛔ {r.blocker}</div>}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Session Terminal (slide-in from right, swipe to go back) ───
function SessionTerminal({ session, messages, onBack, onSend, onRawKey, onInterrupt, keyboardOpen, isProcessing = false, isCompacting = false }: {
  session: { id: string; display: string; relayUrl?: string; relayToken?: string };
  messages: Message[];
  onBack: () => void;
  onSend: (text: string) => void;
  onRawKey?: (key: string) => void;
  onInterrupt: () => void;
  keyboardOpen?: boolean;
  isProcessing?: boolean;
  isCompacting?: boolean;
}) {
  const dragX = useMotionValue(0);
  const swipeStart = useRef<{ x: number } | null>(null);
  const [boardOpen, setBoardOpen] = useState(false);

  // Session-view bottom-bar hide signal (2026-05-31 v5). The session view's
  // disabled TabBar placeholder was floating above the keyboard (the screenshot
  // bug) — it relied on overlays-content, which THIS iOS ignores. Reuse the
  // main-view-proven approach: hide the bar when the layout viewport is clearly
  // shrunk by the keyboard. `--kb` is unusable here (clamped to 0 on this iOS), so
  // we judge `window.innerHeight < screen.height * 0.85` (the same kbUp criterion
  // telemetry uses). Gated to standalone PWA so the desktop/browser (innerH always
  // < screenH) doesn't permanently hide it; the `keyboardOpen` prop (focus
  // heuristic) is an OR fallback so the desktop e2e check still exercises it.
  const [barKbHidden, setBarKbHidden] = useState(false);
  useEffect(() => {
    const compute = () => {
      const sh = window.screen?.height || 0;
      const standalone = (window.navigator as any).standalone === true;
      const shrunk = standalone && sh > 0 && window.innerHeight < sh * 0.85;
      setBarKbHidden(shrunk || !!keyboardOpen);
    };
    compute();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', compute);
    vv?.addEventListener('scroll', compute);
    window.addEventListener('resize', compute);
    return () => {
      vv?.removeEventListener('resize', compute);
      vv?.removeEventListener('scroll', compute);
      window.removeEventListener('resize', compute);
    };
  }, [keyboardOpen]);
  // Resume picker state + loader are KEPT (logic intact, just no header entry now —
  // the board button replaced it). Re-adding the entry = restore the <button> that
  // calls loadResumeSessions (see the commented marker in the header below).
  const [resumeOpen, setResumeOpen] = useState(false);
  const [resumeSessions, setResumeSessions] = useState<{ id: string; slug: string | null; firstMessage: string | null; updatedAt: number }[]>([]);
  const arrowThrottle = useRef({ lastSent: 0, pending: null as string | null, timer: null as ReturnType<typeof setTimeout> | null });

  const loadResumeSessions = useCallback(async () => {
    const token = localStorage.getItem('morph-auth') || '';
    try {
      const res = await fetch('/v2/claude/resumable?limit=20', { headers: { 'Authorization': `Bearer ${token}` } });
      const data = await res.json();
      setResumeSessions(data.sessions || []);
      setResumeOpen(true);
    } catch {}
  }, []);

  // Swipe-back handled entirely by React touch handlers below.
  const flow = useSendFlow(onSend, { relayUrl: session.relayUrl, relayToken: session.relayToken });

  const onTouchStart = (e: React.TouchEvent) => {
    const x = e.touches[0].clientX;
    if (x < 40) swipeStart.current = { x };
  };
  const onTouchMove = (e: React.TouchEvent) => {
    if (!swipeStart.current) return;
    const dx = e.touches[0].clientX - swipeStart.current.x;
    if (dx > 0) dragX.set(dx);
  };
  const onTouchEnd = () => {
    if (!swipeStart.current) return;
    if (dragX.get() > 120) onBack();
    else dragX.set(0);
    swipeStart.current = null;
  };


  return (
    <motion.div
      key="session-terminal"
      data-testid="session-terminal-root"
      initial={{ x: '100%' }} animate={{ x: 0 }} exit={{ x: '100%' }}
      transition={{ type: 'tween', duration: 0.25, ease: 'easeInOut' }}
      style={{ x: dragX, position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
        backgroundColor: 'var(--bg-primary)', zIndex: 50, display: 'flex', flexDirection: 'column' }}
    >
      {/* Narrow left-edge zone for swipe-back — keeps touch handlers off the message area */}
      <div onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd}
        style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: 40, zIndex: 51 }} />
      {/* Header */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 10,
        padding: '12px 12px 8px', paddingTop: 'max(12px, env(safe-area-inset-top))',
        borderBottom: '1px solid rgba(224,160,48,0.15)', flexShrink: 0,
      }}>
        <motion.button whileTap={{ scale: 0.9 }} onClick={onBack}
          style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '4px 8px',
            color: 'var(--warning)', fontSize: 14, display: 'flex', alignItems: 'center', gap: 4 }}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M19 12H5M12 19l-7-7 7-7"/></svg>
          Back
        </motion.button>
        <span style={{ color: 'var(--text-primary)', fontSize: 14, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const }}>
          {session.display}
        </span>
        <span style={{ color: 'var(--text-tertiary)', fontSize: 11, fontFamily: 'Menlo, monospace' }}>{session.id.slice(0, 8)}</span>
        {/* Board entry — replaces the old `resume` button (resume logic kept above;
            to restore it, swap this button's onClick back to loadResumeSessions + label). */}
        {onRawKey && (
          <motion.button whileTap={{ scale: 0.9 }} data-testid="board-entry-btn" onClick={() => setBoardOpen(true)}
            style={{ background: 'none', border: '1px solid var(--border)', borderRadius: 6, cursor: 'pointer',
              padding: '3px 8px', color: 'var(--text-secondary)', fontSize: 11, fontFamily: 'Menlo, monospace' }}>
            board
          </motion.button>
        )}
      </div>

      {/* Nerve Board live panel (replaces resume entry) */}
      <BoardPanel open={boardOpen} onClose={() => setBoardOpen(false)} />

      {/* Resume session picker modal */}
      {resumeOpen && (
        <div style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 60,
          backgroundColor: 'rgba(0,0,0,0.7)', display: 'flex', flexDirection: 'column' }}
          onClick={() => setResumeOpen(false)}>
          <div onClick={e => e.stopPropagation()} style={{
            margin: 'auto 12px', maxHeight: '70vh', backgroundColor: 'var(--bg-primary)',
            borderRadius: 12, border: '1px solid var(--border)', overflow: 'hidden',
            display: 'flex', flexDirection: 'column',
          }}>
            <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)', color: 'var(--text-primary)',
              fontSize: 14, fontWeight: 600 }}>
              Resume Session
            </div>
            <div style={{ overflow: 'auto', flex: 1 }}>
              {resumeSessions.map(s => (
                <button key={s.id} onClick={() => {
                  setResumeOpen(false);
                  onSend(`/resume ${s.id}`);
                }} style={{
                  display: 'block', width: '100%', textAlign: 'left', padding: '10px 16px',
                  border: 'none', borderBottom: '1px solid var(--border)', cursor: 'pointer',
                  backgroundColor: 'transparent', color: 'var(--text-primary)',
                }}>
                  <div style={{ fontSize: 13, fontFamily: 'Menlo, monospace', marginBottom: 2 }}>
                    {s.slug || s.id.slice(0, 8)}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-tertiary)', overflow: 'hidden',
                    textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const }}>
                    {s.firstMessage || '(no message)'}
                  </div>
                  <div style={{ fontSize: 10, color: 'var(--text-tertiary)', marginTop: 2 }}>
                    {new Date(s.updatedAt).toLocaleString()}
                  </div>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Messages + Permission banner + ESC overlay */}
      <div style={{ flex: 1, minHeight: 0, position: 'relative', display: 'flex', flexDirection: 'column' }}>
        <TerminalOverlay messages={messages} visible={true} sessionId={session.id} />
        <PermissionBanner messages={messages} sessionId={session.id} />
        {(() => { const w = isCompacting ? 'compacting...' : isProcessing ? IDLE_WORDS[Math.floor(Date.now() / 4000) % IDLE_WORDS.length] : 'idle'; return (
        <div style={{ position: 'absolute', bottom: 4, right: 8, display: 'flex', alignItems: 'center', gap: 6, pointerEvents: 'none' }}>
          <span data-testid={isCompacting ? 'session-status-compacting' : 'session-status-other'} style={{ color: isCompacting ? '#5e5ce6' : 'var(--text-tertiary)', fontSize: 11, fontFamily: 'Menlo, monospace', fontWeight: isCompacting ? 700 : 400 }}>
            {w}
          </span>
          {onRawKey ? (
            // 2026-05-29: the inline ↓ button moved into TerminalOverlay as a
            // centered, circular, scroll-aware floating pill (Gemini-style),
            // shown only when scrolled up. Nothing renders here for raw sessions.
            null
          ) : (
            <button tabIndex={-1} onPointerDown={(e) => { e.preventDefault(); onInterrupt(); }} style={{
              padding: '3px 10px', borderRadius: 5, cursor: 'pointer', flexShrink: 0,
              border: isProcessing ? '1px solid var(--danger-border)' : '1px solid var(--border)',
              backgroundColor: isProcessing ? 'var(--danger-bg)' : 'var(--bg-elevated)',
              color: isProcessing ? 'var(--danger)' : 'var(--text-tertiary)', fontSize: 11, fontFamily: 'Menlo, monospace',
              pointerEvents: 'auto', touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' as any,
            }}>ESC</button>
          )}
        </div>
        ); })()}
      </div>

      {/* Upload error banner — tap to dismiss */}
      {flow.uploadError && (
        <div onClick={flow.clearUploadError} style={{
          padding: '8px 14px', backgroundColor: 'rgba(255,59,48,0.85)',
          color: 'var(--text-primary)', fontSize: 13, fontFamily: '-apple-system, system-ui, sans-serif',
          flexShrink: 0, cursor: 'pointer',
        }}>
          Upload failed: {flow.uploadError}
        </div>
      )}
      {/* Control keys + quick-send buttons — single row */}
      <div style={{
        display: 'flex', justifyContent: 'center', gap: 6, padding: '6px 12px',
        borderTop: '1px solid rgba(224,160,48,0.12)', flexShrink: 0,
      }}>
        {onRawKey && <>
          <button onPointerDown={(e) => { e.preventDefault(); onRawKey('\x1b'); }}
            style={{
              flex: 1, maxWidth: 56, padding: '8px 0', borderRadius: 6, cursor: 'pointer',
              border: isProcessing ? '1px solid var(--danger-border)' : '1px solid var(--border)',
              backgroundColor: isProcessing ? 'var(--danger-bg)' : 'var(--bg-elevated)',
              color: isProcessing ? 'var(--danger)' : 'var(--text-secondary)', fontSize: 13, fontFamily: 'Menlo, monospace',
              touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' as any,
            }}>ESC</button>
          {[
            { label: '\u2191', key: '\x1b[A' },
            { label: '\u2193', key: '\x1b[B' },
            { label: '\u21B5', key: '\r' },
          ].map(({ label, key }) => (
            <button key={label} onPointerDown={(e) => {
              e.preventDefault();
              if ((key === '\x1b[A' || key === '\x1b[B') && onRawKey) {
                // Throttle arrows: 2s cooldown, last direction wins
                const now = Date.now();
                const t = arrowThrottle.current;
                t.pending = key;
                if (now - t.lastSent >= 2000) {
                  t.lastSent = now; t.pending = null;
                  if (t.timer) { clearTimeout(t.timer); t.timer = null; }
                  onRawKey(key);
                } else if (!t.timer) {
                  const wait = 2000 - (now - t.lastSent);
                  t.timer = setTimeout(() => {
                    t.timer = null;
                    if (t.pending && onRawKey) {
                      t.lastSent = Date.now();
                      const k = t.pending; t.pending = null;
                      onRawKey(k);
                    }
                  }, wait);
                }
              } else if (onRawKey) {
                onRawKey(key);
              }
            }}
              style={{
                flex: 1, maxWidth: 56, padding: '8px 0', borderRadius: 6, cursor: 'pointer',
                border: '1px solid var(--border)', backgroundColor: 'var(--bg-elevated)',
                color: 'var(--text-secondary)', fontSize: 16, fontFamily: 'Menlo, monospace',
                touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' as any,
              }}>{label}</button>
          ))}
        </>}
        {['Continue', 'OK'].map((txt) => (
          <button key={txt} onPointerDown={(e) => { e.preventDefault(); flow.handleSend(txt.toLowerCase()); }}
            style={{
              flex: 1, maxWidth: 72, padding: '8px 0', borderRadius: 6, cursor: 'pointer',
              border: '1px solid var(--accent)',
              backgroundColor: 'var(--accent-bg)',
              color: 'var(--accent)', fontSize: 13, fontWeight: 600, fontFamily: 'Menlo, monospace',
              touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' as any,
            }}>{txt}</button>
        ))}
      </div>
      {/* 2026-05-28 outbox status strip — shows N pending sends + failed retries.
          Only renders when there's something to surface; otherwise zero footprint. */}
      <OutboxStrip />
      {/* Shared InputBar — amber tint, no terminal toggle (header has Back) */}
      <InputBar
        onSend={flow.handleSend} onStop={onInterrupt}
        isProcessing={isProcessing} connected={true}
        onAttach={flow.toggleAttach}
        onSketch={() => flow.setSketchOpen(true)}
        pendingSketch={flow.pendingSketch ? flow.pendingSketch.dataUrl : null}
        pendingFile={flow.pendingFile ? (flow.pendingFile.isImage ? 'image' : 'file') : null}
        onClearPending={flow.clearPending}
        tint="amber"
        keyboardOpen={keyboardOpen}
        isUploading={flow.isUploading}
        storageKey={`morph-draft-${session.id}`}
      />
      {/* Disabled TabBar — visual placeholder that keeps the InputBar aligned.
          HIDDEN while the keyboard is up (barKbHidden) so it can't float above the
          keyboard on this iOS (overlays-content is ignored here; --kb is 0). The
          InputBar stays — it's revealed by the layout shrink itself. */}
      <TabBar tab="canvas" onTab={() => {}} disabled kbHidden={barKbHidden} />

      {/* Session attach menu */}
      <AnimatePresence>
        {flow.attachMenu && (<>
          <motion.div key="s-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }} onClick={() => flow.setAttachMenu(false)}
            style={{ position: 'fixed', inset: 0, zIndex: 998 }} />
          <motion.div key="s-menu" initial={{ scale: 0.3, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.3, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 500, damping: 25 }}
            style={{ position: 'absolute', bottom: 60, left: 12, zIndex: 999,
              backgroundColor: 'var(--bg-elevated)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
              borderRadius: 14, padding: '4px 0', minWidth: 200,
              boxShadow: '0 8px 40px rgba(0,0,0,0.6)', border: '1px solid rgba(224,160,48,0.15)',
              transformOrigin: 'bottom left' }}>
            {[
              { label: 'Add Photo', icon: (<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/></svg>), action: () => flow.uploadFile('image/*') },
              { label: 'Attach File', icon: (<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/></svg>), action: () => flow.uploadFile('.pdf,.md,.txt,.csv,.json,.py,.js,.ts,.jsx,.tsx') },
              { label: 'Sketch', icon: (<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M17 3a2.85 2.85 0 114 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>), action: () => { flow.setAttachMenu(false); flow.setSketchOpen(true); } },
            ].map((item, i) => (
              <div key={item.label}>
                {i > 0 && <div style={{ height: 1, backgroundColor: 'var(--border)', margin: '0 12px' }} />}
                <button tabIndex={-1} onClick={item.action} style={{
                  display: 'flex', alignItems: 'center', gap: 12, width: '100%',
                  padding: '11px 16px', border: 'none', cursor: 'pointer',
                  backgroundColor: 'transparent', color: 'var(--text-primary)',
                  fontSize: 15, textAlign: 'left', fontFamily: '-apple-system, system-ui, sans-serif',
                }}><span style={{ color: 'var(--warning)', display: 'flex' }}>{item.icon}</span> {item.label}</button>
              </div>
            ))}
          </motion.div>
        </>)}
      </AnimatePresence>

      {/* Session sketch overlay */}
      {flow.sketchOpen && createPortal(
        <Sketch onInsert={flow.handleSketchInsert} onClose={() => flow.setSketchOpen(false)} />,
        document.body
      )}
    </motion.div>
  );
}

// 2026-05-28 OutboxStrip — small status pill above InputBar showing pending
// sends. Only mounts when outbox has at least one entry (pending or failed).
// Design tokens only.
function OutboxStrip() {
  const [items, setItems] = useState(() => outbox.getAll());
  useEffect(() => outbox.onChange(() => setItems(outbox.getAll())), []);
  const pending = items.filter(x => x.status === 'pending');
  const failed = items.filter(x => x.status === 'failed');
  if (pending.length === 0 && failed.length === 0) return null;
  return (
    <div
      data-testid="outbox-strip"
      style={{
        display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
        padding: '6px 12px',
        borderTop: '1px solid var(--border)',
        background: 'var(--bg-elevated)',
        fontFamily: 'Menlo, monospace', fontSize: 11,
      }}
    >
      {pending.length > 0 && (
        <span data-testid="outbox-pending" style={{ color: 'var(--text-secondary)' }}>
          ⏳ {pending.length} pending
        </span>
      )}
      {failed.map(e => (
        <span key={e.uuid} data-testid="outbox-failed-row" style={{
          display: 'inline-flex', alignItems: 'center', gap: 6,
          color: 'var(--danger)',
        }}>
          ❌ {e.message.slice(0, 24).replace(/\r/g, '')}…
          <button
            data-testid="outbox-retry"
            data-uuid={e.uuid}
            onClick={() => outbox.retry(e.uuid)}
            style={{
              padding: '1px 8px', borderRadius: 4,
              border: '1px solid var(--danger-border)',
              background: 'transparent',
              color: 'var(--danger)',
              fontSize: 10, fontFamily: 'inherit', cursor: 'pointer',
            }}
          >retry</button>
          <button
            data-testid="outbox-dismiss"
            data-uuid={e.uuid}
            onClick={() => outbox.remove(e.uuid)}
            style={{
              padding: '1px 6px', borderRadius: 4,
              border: '1px solid var(--border)',
              background: 'transparent',
              color: 'var(--text-tertiary)',
              fontSize: 10, fontFamily: 'inherit', cursor: 'pointer',
            }}
          >×</button>
        </span>
      ))}
    </div>
  );
}

// BannerGate decides whether to MOUNT OfflineBanner at all.
// Watches connState + health.diagnose() — mounts banner if either signals trouble.
// Unmounting tears down the 1s interval so we don't pay a timer when healthy.
function BannerGate({ connState }: { connState: string }) {
  const [, force] = useState(0);
  useEffect(() => {
    const unsub = onHealthChange(() => force(n => n + 1));
    return unsub;
  }, []);
  const diag = diagnose();
  if (connState === 'connected' && !diag) return null;
  return <OfflineBanner />;
}

// ─── Offline banner: 3s grace (no UI flash on PWA resume), then "reconnecting",
// then DIAGNOSTIC line after 8s identifying which layer broke (SW / WS / API).
// 2026-05-27: replaced single "Mac is offline" with diagnose() from health.ts +
// retry button. Layer detection lets user act (check Clash Verge / reload)
// instead of guessing.
function OfflineBanner() {
  const [elapsed, setElapsed] = useState(0);
  const [tick, setTick] = useState(0); // bump every 1s so "上次成功 Xs 前" stays fresh
  const [, force] = useState(0);

  useEffect(() => {
    // Reset elapsed on PWA resume (visibilitychange→visible) so user gets full grace on each reopen
    const onVis = () => { if (document.visibilityState === 'visible') setElapsed(0); };
    document.addEventListener('visibilitychange', onVis);
    // Don't tick (or escalate the banner) while the user is typing — a banner
    // popping in would shift the layout under the cursor. Resumes on blur.
    const t = setInterval(() => { if (isUserEditing()) return; setElapsed(s => s + 1); setTick(t => t + 1); }, 1000);
    const unsub = onHealthChange(() => force(n => n + 1));
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVis); unsub(); };
  }, []);

  if (elapsed < 3) return null; // grace window — if reconnect succeeds in <3s, never paint

  const diag: Diagnosis = elapsed >= 8 ? diagnose() : null;
  const isOffline = elapsed >= 8;

  // During 3-8s: keep simple "reconnecting..." (no panic yet)
  // After 8s: show full diagnostic line + retry button
  void tick;

  const handleRetry = () => {
    // Try (a) reconnect socket first; if that doesn't help in 4s, hard reload.
    try { connect(); } catch {}
    setTimeout(() => {
      const d = diagnose();
      if (d && (d.kind === 'sw-fail' || d.kind === 'ws-disconnect')) {
        // Hard reload as last resort — SW + bundle re-fetch
        window.location.reload();
      }
    }, 4000);
  };

  return (
    <div
      data-testid="offline-banner"
      data-diagnosis-kind={diag?.kind || (isOffline ? 'unknown' : 'reconnecting')}
      style={{
        position: 'fixed', top: 0, left: 0, right: 0, zIndex: 99999,
        padding: `max(6px, env(safe-area-inset-top)) 12px 6px`,
        fontSize: 12, fontFamily: 'Menlo, monospace',
        color: isOffline ? 'var(--danger)' : 'var(--warning)',
        backgroundColor: isOffline ? 'var(--danger-bg)' : 'transparent',
        transition: 'background-color 0.3s, color 0.3s',
        display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
      }}
    >
      <span style={{ flex: '1 1 auto', textAlign: 'center', whiteSpace: 'normal', wordBreak: 'break-word', lineHeight: 1.35, pointerEvents: 'none' }}>
        {isOffline
          ? (diag?.text || '❌ relay 没回应 — 检查 Clash Verge / 网络')
          : 'reconnecting...'}
      </span>
      {isOffline && (
        <button
          data-testid="offline-banner-retry"
          onClick={handleRetry}
          style={{
            flex: '0 0 auto',
            padding: '2px 10px', borderRadius: 8,
            border: '1px solid var(--danger)', background: 'transparent',
            color: 'var(--danger)', fontSize: 11, fontFamily: 'inherit',
            cursor: 'pointer', pointerEvents: 'auto',
          }}
        >
          retry
        </button>
      )}
    </div>
  );
}

// 2026-05-27 file preview modal — fetched from /v2/claude/file with auth.
// Renders markdown / code (basic syntax highlight) / plain text per kind.
type FilePreviewState = {
  path: string;
  kind: 'md' | 'code' | 'text';
  ext: string;
  content: string;
  size: number;
  truncated: boolean;
} | null;

function highlightCode(text: string, ext: string): React.ReactNode {
  // Lightweight regex-based highlighter (zero deps). Tokenize comments,
  // strings, numbers, keywords. Design tokens for color.
  const KW_BY_EXT: Record<string, string[]> = {
    py: ['def', 'class', 'import', 'from', 'as', 'if', 'elif', 'else', 'for', 'while', 'try', 'except', 'finally', 'return', 'yield', 'with', 'in', 'not', 'and', 'or', 'is', 'None', 'True', 'False', 'pass', 'break', 'continue', 'lambda', 'async', 'await'],
    ts: ['const', 'let', 'var', 'function', 'class', 'interface', 'type', 'import', 'from', 'export', 'default', 'if', 'else', 'for', 'while', 'return', 'async', 'await', 'try', 'catch', 'finally', 'new', 'this', 'super', 'extends', 'implements', 'public', 'private', 'protected', 'readonly', 'static', 'true', 'false', 'null', 'undefined'],
    js: ['const', 'let', 'var', 'function', 'class', 'import', 'from', 'export', 'default', 'if', 'else', 'for', 'while', 'return', 'async', 'await', 'try', 'catch', 'finally', 'new', 'this', 'true', 'false', 'null', 'undefined'],
    json: ['true', 'false', 'null'],
  };
  const keywords = new Set(KW_BY_EXT[ext] || KW_BY_EXT.js);
  const tokens: React.ReactNode[] = [];
  // Pattern: comment | string | number | identifier | rest
  const re = /(#[^\n]*|\/\/[^\n]*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][\w]*\b)/g;
  let last = 0; let m: RegExpExecArray | null; let k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) tokens.push(text.slice(last, m.index));
    const t = m[0];
    let color: string | null = null;
    if (t.startsWith('#') || t.startsWith('//')) color = 'var(--text-tertiary)';
    else if (t.startsWith('"') || t.startsWith("'") || t.startsWith('`')) color = 'var(--warning)';
    else if (/^\d/.test(t)) color = 'var(--accent)';
    else if (keywords.has(t)) color = 'var(--accent)';
    if (color) tokens.push(<span key={`tk${k++}`} style={{ color }}>{t}</span>);
    else tokens.push(t);
    last = m.index + t.length;
  }
  if (last < text.length) tokens.push(text.slice(last));
  return <>{tokens}</>;
}

function renderMarkdownSimple(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let k = 0;
  let inCode = false;
  let codeBuf: string[] = [];
  const flushCode = () => {
    if (codeBuf.length === 0) return;
    out.push(
      <pre key={`code${k++}`} style={{
        background: 'var(--bg-elevated)', padding: 10, borderRadius: 6,
        overflowX: 'auto', fontSize: 12, fontFamily: 'Menlo, monospace',
        color: 'var(--text-primary)', margin: '6px 0', whiteSpace: 'pre',
      }}>{codeBuf.join('\n')}</pre>,
    );
    codeBuf = [];
  };
  for (const line of text.split('\n')) {
    if (line.startsWith('```')) {
      if (inCode) { flushCode(); inCode = false; } else { inCode = true; }
      continue;
    }
    if (inCode) { codeBuf.push(line); continue; }
    if (line.startsWith('# ')) {
      out.push(<div key={`h${k++}`} style={{ fontSize: 16, fontWeight: 700, color: 'var(--text-primary)', margin: '8px 0 4px' }}>{line.slice(2)}</div>);
    } else if (line.startsWith('## ')) {
      out.push(<div key={`h${k++}`} style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)', margin: '6px 0 3px' }}>{line.slice(3)}</div>);
    } else if (line.startsWith('### ')) {
      out.push(<div key={`h${k++}`} style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-secondary)', margin: '4px 0 2px' }}>{line.slice(4)}</div>);
    } else if (line === '') {
      out.push(<div key={`b${k++}`} style={{ height: 6 }} />);
    } else {
      out.push(<div key={`l${k++}`} style={{ color: 'var(--text-primary)', fontSize: 13, lineHeight: 1.5 }}>{renderInlineMd(line)}</div>);
    }
  }
  flushCode();
  return out;
}

function FilePreviewModal({ state, onClose }: { state: FilePreviewState; onClose: () => void }) {
  if (!state) return null;
  const fileName = state.path.split('/').pop() || state.path;
  return createPortal(
    <div
      data-testid="file-preview-modal"
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, zIndex: 100000,
        background: 'rgba(0,0,0,0.7)',
        display: 'flex', alignItems: 'flex-end', justifyContent: 'center',
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: '100%', maxWidth: 600,
          maxHeight: '80vh',
          background: 'var(--bg-primary)',
          borderTopLeftRadius: 14, borderTopRightRadius: 14,
          display: 'flex', flexDirection: 'column',
          overflow: 'hidden',
          paddingBottom: 'max(8px, env(safe-area-inset-bottom))',
        }}
      >
        {/* Header */}
        <div style={{
          display: 'flex', alignItems: 'center', gap: 8,
          padding: '12px 14px',
          borderBottom: '1px solid var(--border)',
          flexShrink: 0,
        }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 14, color: 'var(--text-primary)', fontFamily: 'Menlo, monospace', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {fileName}
            </div>
            <div style={{ fontSize: 10, color: 'var(--text-tertiary)', fontFamily: 'Menlo, monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {state.path} · {state.size}B {state.truncated ? '(first 2KB)' : ''}
            </div>
          </div>
          <button
            data-testid="file-preview-close"
            onClick={onClose}
            style={{
              padding: '4px 10px', borderRadius: 6,
              border: '1px solid var(--border)',
              background: 'var(--bg-elevated)',
              color: 'var(--text-secondary)',
              fontSize: 12, fontFamily: 'Menlo, monospace',
              cursor: 'pointer',
            }}
          >close</button>
        </div>
        {/* Body */}
        <div data-testid="file-preview-body" style={{
          flex: 1, minHeight: 0, overflow: 'auto',
          padding: '10px 14px',
          fontFamily: 'Menlo, monospace', fontSize: 12,
          color: 'var(--text-primary)',
          WebkitOverflowScrolling: 'touch' as any,
        }}>
          {state.kind === 'md' ? renderMarkdownSimple(state.content)
            : state.kind === 'code' ? (
              <pre style={{ margin: 0, whiteSpace: 'pre', overflowX: 'auto' }}>
                {highlightCode(state.content, state.ext)}
              </pre>
            ) : (
              <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--text-secondary)' }}>
                {state.content}
              </pre>
            )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ─── Update toast ───
// Standard update-on-click flow. A new SW WAITS (it no longer skipWaiting on
// install), so a plain location.reload() would just re-run the OLD controller.
// Flow: a NEW sw.js installs and WAITS → toast → tap Refresh → postMessage
//   SKIP_WAITING → SW skipWaiting() → `controllerchange` → reload onto the NEW SW.
//
// 2026-05-29 fix (phantom-update loop): the toast used to ALSO show on the SW's
// `morph-update-available` (HTML-diff) message. That fired on EVERY load (the
// SW's cached '/' never converged to the no-store network copy → diff always
// true), so even when the controlling SW was already newest there was NO
// reg.waiting → Refresh fell to a plain reload → the message re-fired →
// toast came back ("没反应 / 关不掉"). We now drive the toast SOLELY off a real
// waiting SW (reg.waiting / updatefound). Since every deploy rewrites sw.js
// (sw-precache injects the new bundle hash) a genuine update always produces a
// waiting worker, so this is both correct AND non-phantom. Refresh with no
// waiting worker simply dismisses — it never blind-reloads.
function UpdateToast() {
  const [show, setShow] = useState(false);
  const regRef = useRef<ServiceWorkerRegistration | null>(null);
  // Guards the one-shot reload (shared between the controllerchange handler and
  // the Refresh-timeout fallback so they can't double-fire).
  const reloadedRef = useRef(false);

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    // Reload exactly once when the new SW takes control (skipped on first-ever
    // install, where there's no prior controller to replace).
    const hadController = !!navigator.serviceWorker.controller;
    clientLog('toast_mount', { hadController });
    const onControllerChange = () => {
      clientLog('toast_controllerchange', { reloaded: reloadedRef.current, hadController });
      if (reloadedRef.current || !hadController) return;
      reloadedRef.current = true;
      clientLog('toast_reload', {});
      window.location.reload();
    };
    navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);

    let poll: ReturnType<typeof setInterval> | undefined;
    navigator.serviceWorker.getRegistration().then((reg) => {
      if (!reg) { clientLog('toast_no_registration', {}); return; }
      regRef.current = reg;
      // Show ONLY when a real new worker is waiting to take over — never on a
      // bare HTML-diff (the old phantom source).
      const checkWaiting = () => {
        if (reg.waiting && navigator.serviceWorker.controller) { clientLog('toast_waiting_detected', {}); setShow(true); if (poll) clearInterval(poll); }
      };
      checkWaiting();
      // A new SW finishing install while the page is open.
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        clientLog('toast_updatefound', { hasInstalling: !!nw });
        if (!nw) return;
        nw.addEventListener('statechange', () => {
          clientLog('toast_statechange', { state: nw.state, hasController: !!navigator.serviceWorker.controller });
          if (nw.state === 'installed' && navigator.serviceWorker.controller) checkWaiting();
        });
      });
      // Belt-and-suspenders: events can race the registration lookup, so poll
      // for a waiting worker for a short window.
      poll = setInterval(checkWaiting, 1000);
      setTimeout(() => poll && clearInterval(poll), 30000);
    });

    return () => {
      navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
      if (poll) clearInterval(poll);
    };
  }, []);

  const onRefresh = async () => {
    const reg = regRef.current || (await navigator.serviceWorker.getRegistration());
    clientLog('refresh_click', { hasWaiting: !!reg?.waiting, hasInstalling: !!reg?.installing, hasController: !!navigator.serviceWorker.controller, controller: navigator.serviceWorker.controller?.scriptURL || null });
    if (reg?.waiting) {
      // Tell the waiting SW to activate; controllerchange → reload handles the rest.
      clientLog('refresh_post_skip_waiting', {});
      reg.waiting.postMessage({ type: 'SKIP_WAITING' });
      // Safety net: if controllerchange hasn't fired in 3s the chain stalled —
      // the new SW is installed, so a reload will pick it up (this is the genuine
      // waiting case, NOT a phantom, so reloading is correct here).
      setTimeout(() => {
        if (!reloadedRef.current) { reloadedRef.current = true; clientLog('refresh_timeout_force_reload', { stillControlled: navigator.serviceWorker.controller?.scriptURL || null }); window.location.reload(); }
      }, 3000);
      return;
    }
    if (reg?.installing) {
      // Not done installing yet — skip as soon as it is.
      clientLog('refresh_installing_wait', {});
      const sw = reg.installing;
      sw.addEventListener('statechange', () => {
        clientLog('refresh_installing_statechange', { state: sw.state, hasWaiting: !!reg.waiting });
        if (sw.state === 'installed') reg.waiting?.postMessage({ type: 'SKIP_WAITING' });
      });
      return;
    }
    // No waiting/installing worker → there is nothing to update to. Just dismiss
    // the toast (never blind-reload — that was the phantom loop). The toast
    // shouldn't even be visible in this state, but guard anyway.
    clientLog('refresh_dismiss_no_waiting', {});
    setShow(false);
  };

  if (!show) return null;
  return createPortal(
    <div data-testid="update-toast" style={{
      position: 'fixed', left: '50%', transform: 'translateX(-50%)',
      bottom: 'calc(76px + env(safe-area-inset-bottom, 0px))', zIndex: 99999,
      display: 'flex', alignItems: 'center', gap: 12, padding: '10px 14px',
      borderRadius: 12, backgroundColor: 'var(--bg-elevated)', border: '1px solid var(--border)',
      boxShadow: '0 4px 20px var(--bg-overlay)', WebkitBackdropFilter: 'blur(12px)', backdropFilter: 'blur(12px)',
      maxWidth: 'calc(100% - 24px)',
    }}>
      <span style={{ color: 'var(--text-primary)', fontSize: 13 }}>New version available</span>
      <button data-testid="update-refresh" onClick={onRefresh} style={{
        padding: '6px 14px', borderRadius: 8, border: '1px solid var(--accent)', cursor: 'pointer',
        backgroundColor: 'var(--accent-bg)', color: 'var(--accent)', fontSize: 13, fontWeight: 600,
        touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' as any,
      }}>Refresh</button>
    </div>,
    document.body,
  );
}

// ─── App ───
export default function App() {
  const [authed, setAuthed] = useState(() => !!localStorage.getItem(PASS_KEY));
  // Restore the last-active tab so a remount lands where the user left off.
  const initialTab = (() => { try { const t = localStorage.getItem('morph-tab') || 'canvas'; return (t === 'drafts' || t === 'asks') ? 'inbox' : t; } catch { return 'canvas'; } })();
  const [tab, setTab] = useState(initialTab);
  const [messages, setMessages] = useState<Message[]>([]);
  const [connState, setConnState] = useState(getState());
  const [isProcessing, setIsProcessing] = useState(false);
  const [isCompacting, setIsCompacting] = useState(false);
  const compactTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 2026-05-27 file preview modal state
  const [filePreview, setFilePreview] = useState<FilePreviewState>(null);
  const [filePreviewLoading, setFilePreviewLoading] = useState(false);
  useEffect(() => {
    (window as any).__morphOpenFilePreview = async (path: string) => {
      const token = localStorage.getItem('morph-auth') || '';
      setFilePreviewLoading(true);
      try {
        const res = await fetch(`/v2/claude/file?path=${encodeURIComponent(path)}`, {
          headers: { 'Authorization': `Bearer ${token}` },
        });
        if (!res.ok) { setFilePreview({ path, kind: 'text', ext: '', content: `[error: ${res.status}]`, size: 0, truncated: false }); return; }
        const data = await res.json();
        setFilePreview(data);
      } catch (e: any) {
        setFilePreview({ path, kind: 'text', ext: '', content: `[error: ${e?.message || e}]`, size: 0, truncated: false });
      } finally {
        setFilePreviewLoading(false);
      }
    };
    return () => { delete (window as any).__morphOpenFilePreview; };
  }, []);
  const [canvasLoaded, setCanvasLoaded] = useState(false);
  const mainFlow = useSendFlow(send);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [selectedSession, setSelectedSession] = useState<{ id: string; display: string; relayUrl?: string; relayToken?: string; project?: string; envId?: string; isNew?: boolean; underlyingSessionId?: string; textPreview?: string } | null>(() => {
    try { const s = sessionStorage.getItem('morph-selected-session'); return s ? JSON.parse(s) : null; } catch { return null; }
  });
  const [sessionMessages, setSessionMessages] = useState<Message[]>([]);

  // 2026-05-28 durable-messaging:
  //  - outboxEntries: live mirror of outbox for "N pending" badge + per-entry retry button
  //  - direct-send-ack handler: flips the optimistic chat bubble's pending=false
  //    when relay confirms delivery.
  const [outboxEntries, setOutboxEntries] = useState<OutboxEntry[]>(() => outbox.getAll());
  useEffect(() => {
    const unsub = outbox.onChange(() => setOutboxEntries(outbox.getAll()));
    return unsub;
  }, []);
  useEffect(() => {
    const unsub = onDirectSendAck(({ client_uuid }) => {
      // Drop the pending flag on the optimistic chat bubble (id == uuid).
      setSessionMessages(prev => prev.map(m => (m as any).id === client_uuid ? ({ ...(m as any), pending: false }) : m));
      outbox.markAcked(client_uuid);
    });
    return unsub;
  }, []);

  // Lazy-mount tabs until first visit (#1 from perf audit 2026-05-16) — but if a
  // tab was restored from localStorage, mount it immediately so the restored tab
  // actually renders (otherwise it'd show blank until re-tapped).
  const [hasVisitedConfig, setHasVisitedConfig] = useState(initialTab === 'config');
  // Avoids firing /v1/drafts + /v1/schedule + /v1/asks on cold load when the user
  // lands on Canvas. One flag now (Drafts + Asks merged into the Inbox tab).
  const [hasVisitedInbox, setHasVisitedInbox] = useState(initialTab === 'inbox');
  // Perf: defer Canvas iframe mount past first paint (#6 from perf audit). Canvas
  // is the default tab so the iframe used to fetch canvas.html during FCP. After
  // first paint we flip this to true via requestIdleCallback / setTimeout fallback.
  const [canvasIframeMounted, setCanvasIframeMounted] = useState(false);
  useEffect(() => {
    const ric = (globalThis as any).requestIdleCallback as ((cb: () => void, opts?: any) => number) | undefined;
    const trigger = () => setCanvasIframeMounted(true);
    const handle = ric ? ric(trigger, { timeout: 1500 }) : setTimeout(trigger, 200);
    return () => {
      if (ric) (globalThis as any).cancelIdleCallback?.(handle);
      else clearTimeout(handle as any);
    };
  }, []);
  const liveSessionIdRef = useRef<string | null>(null); // tracks active process ID after resume
  const sessionAliveCache = useRef<Map<string, { alive: boolean; ts: number; terminal?: boolean }>>(new Map());
  const sessionSendQueue = useRef<Array<() => Promise<void>>>([]);
  const sessionSendBusy = useRef(false);
  const idleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [sessionIsProcessing, setSessionIsProcessing] = useState(false);
  const sessionIdleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [sessionIsCompacting, setSessionIsCompacting] = useState(false);
  const sessionCompactTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputBarRef = useRef<HTMLDivElement>(null);

  // Detect iOS keyboard — instant on focus, visualViewport confirms
  useEffect(() => {
    const vv = window.visualViewport;
    // TELEMETRY (2026-05-31, breaks the desktop-can't-repro blind loop): log the
    // real viewport/nav geometry to client-events so Nerve can read the DEVICE
    // ground truth from the relay log. Verdict for "TabBar pinned to physical
    // bottom": tabBottom ≈ screenH. If tabBottom << screenH while a keyboard is
    // open, the bar still lifted.
    // VERDICT HARNESS (2026-05-31 v4): emit a DETERMINISTIC nav verdict from the
    // real device. The ask is "the nav must never float above the keyboard". That
    // holds iff, while the keyboard is up (kbUp), the bar is EITHER hidden
    // (`display:none` → navHidden) OR flush with the physical bottom
    // (gap = screenH − tabBottom ≤ 8px). v4 ships the hide approach, so on-device
    // we expect navHidden=true. Read with: node relay/scripts/nav-verdict.mjs
    const PIN_TOL = 8;
    const logKbGeom = (phase: string) => {
      // Measure the bar ACTUALLY ON SCREEN in the current view (main XOR session
      // both use data-testid=tab-bar; in the session view only the session bar is
      // mounted). Find the first VISIBLE one; if none is visible the nav is hidden.
      const bars = Array.from(document.querySelectorAll('[data-testid="tab-bar"]')) as HTMLElement[];
      const el = bars.find((b) => b.offsetParent !== null && b.getBoundingClientRect().height > 0) || null;
      const tb = el?.getBoundingClientRect();
      const navHidden = !el; // no visible bar → nav not floating
      const screenH = window.screen.height;
      const vvH = vv ? Math.round(vv.height) : null;
      const tabBottom = (tb && !navHidden) ? Math.round(tb.bottom) : null;
      const kbUp = !!vv && vvH !== null && vvH < screenH * 0.85; // keyboard genuinely covering
      const gap = tabBottom !== null ? screenH - tabBottom : null;
      // pinned verdict — only meaningful when kbUp. Hidden counts as pinned.
      const pinned = kbUp ? (navHidden || (gap !== null && gap <= PIN_TOL)) : null;
      clientLog('kb_geom', {
        phase,
        standalone: (window.navigator as any).standalone === true,
        kbUp,
        navHidden,
        pinned,
        gap,
        innerH: window.innerHeight,
        vvH,
        vvTop: vv ? Math.round(vv.offsetTop) : null,
        docClientH: document.documentElement.clientHeight,
        tabTop: (tb && !navHidden) ? Math.round(tb.top) : null,
        tabBottom,
        screenH,
        realH: getComputedStyle(document.documentElement).getPropertyValue('--real-h').trim(),
        kb: getComputedStyle(document.documentElement).getPropertyValue('--kb').trim(),
      });
    };
    // Instant: set keyboardOpen=true on textarea/input focus (before viewport resizes)
    const onFocusIn = (e: FocusEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'TEXTAREA' || tag === 'INPUT') {
        setKeyboardOpen(true);
        // Let iOS finish animating the keyboard + settle the viewport, then measure.
        setTimeout(() => logKbGeom('focus_settled'), 400);
      }
    };
    const onFocusOut = (e: FocusEvent) => {
      const related = e.relatedTarget as HTMLElement;
      if (!related || (related.tagName !== 'TEXTAREA' && related.tagName !== 'INPUT')) {
        // Delay blur slightly — iOS may refocus during keyboard dismiss animation
        setTimeout(() => {
          if (document.activeElement?.tagName !== 'TEXTAREA' && document.activeElement?.tagName !== 'INPUT') {
            setKeyboardOpen(false);
          }
        }, 50);
      }
    };
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);
    // Backup: visualViewport resize (catches edge cases like external keyboard)
    let t: ReturnType<typeof setTimeout>;
    const onResize = () => {
      if (!vv || document.visibilityState === 'hidden') return;
      clearTimeout(t);
      t = setTimeout(() => {
        const ratio = vv.height / window.screen.height;
        const isOpen = ratio < 0.75;
        dbg(`keyboard: ratio=${ratio.toFixed(2)} vvh=${Math.round(vv.height)} screenH=${window.screen.height} open=${isOpen}`);
        setKeyboardOpen(isOpen);
        logKbGeom(isOpen ? 'vv_resize_open' : 'vv_resize_closed');
      }, 80);
    };
    vv?.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', onFocusOut, true);
      vv?.removeEventListener('resize', onResize);
      clearTimeout(t);
    };
  }, []);

  // DIAGNOSTIC (2026-05-29): remote-log any scroll of a tab list that happens
  // WHILE the user is typing — the smoking gun for bug B ("list jumps, can't
  // finish typing"). Capture phase so it catches inner overflow scrollers, not
  // just window. Throttled to one log per ~400ms per scroller.
  useEffect(() => {
    let last = 0;
    const onScrollCapture = (e: Event) => {
      const el = e.target as HTMLElement | null;
      if (!el || !el.getAttribute) return;
      const tab = el.getAttribute?.('data-tab');
      if (!tab || (tab !== 'asks' && tab !== 'drafts')) return;
      if (!isUserEditing()) return;
      const now = Date.now();
      if (now - last < 400) return;
      last = now;
      clientLog('scroll_while_editing', { tab, scrollTop: Math.round(el.scrollTop), focused: (document.activeElement as HTMLElement | null)?.getAttribute?.('data-field') || null });
    };
    document.addEventListener('scroll', onScrollCapture, true);
    return () => document.removeEventListener('scroll', onScrollCapture, true);
  }, []);

  // Debug: log focus/blur on any element
  useEffect(() => {
    function onFocus(e: FocusEvent) {
      const t = e.target as HTMLElement;
      dbg(`focus: ${t.tagName}${t.id ? '#'+t.id : ''} class=${(t.className||'').toString().slice(0,20)}`);
    }
    function onBlur(e: FocusEvent) {
      const t = e.target as HTMLElement;
      dbg(`blur: ${t.tagName}${t.id ? '#'+t.id : ''} → relatedTarget=${(e.relatedTarget as HTMLElement)?.tagName || 'null'}`);
    }
    document.addEventListener('focus', onFocus, true);
    document.addEventListener('blur', onBlur, true);
    return () => { document.removeEventListener('focus', onFocus, true); document.removeEventListener('blur', onBlur, true); };
  }, []);

  // Preload all session histories into cache — deferred so cold load is not competing
  const sessionCache = useRef<Map<string, Message[]>>(new Map());
  const sessionCacheTs = useRef<Map<string, number>>(new Map());
  // Session history is loaded on-demand when a pane is tapped — no preloading.

  // SAFETY: register all locally-stored envs as relays immediately on auth
  // Prevents cross-env leak when env was added via URL param or Config and page reloads
  useEffect(() => {
    if (!authed) return;
    const token = localStorage.getItem(PASS_KEY) || '';
    const envs = getEnvironments().filter(e => e.relayUrl && e.id !== 'workspace');
    envs.forEach(env => {
      addRelay({ id: env.id, url: env.relayUrl, token: env.token || token, label: env.label });
    });
  }, [authed]);

  // Pull server-defined environments from relay (runs once after auth)
  // Relay can push any env via RELAY_ENVS env var — no per-device config needed
  useEffect(() => {
    if (!authed) return;
    const token = localStorage.getItem(PASS_KEY) || '';
    fetch('/v2/claude/environments', { headers: { 'Authorization': `Bearer ${token}` } })
      .then(r => r.json())
      .then(data => {
        if (!Array.isArray(data.environments) || data.environments.length === 0) return;
        const current = getEnvironments();
        // Full-replace server-managed envs (by id) to avoid ghost accumulation
        const serverIds = new Set(data.environments.map((e: any) => e.id).filter(Boolean));
        const merged = current.filter(e => !serverIds.has(e.id));
        for (const env of data.environments) {
          if (!env.relayUrl) continue;
          merged.push({ id: env.id || `env_${Date.now()}`, label: env.label || env.relayUrl, relayUrl: env.relayUrl, token: env.token || undefined, maxSessions: env.maxSessions || 6 });
          const relayConfig: RelayConfig = {
            id: env.id,
            url: env.relayUrl,
            token: env.token || token,
            label: env.label,
            socketPath: env.socketPath,
          };
          addRelay(relayConfig);
        }
        saveEnvironments(merged);
      })
      .catch(() => {});
  }, [authed]);

  // Import env from URL param: ?addEnv=<base64-json>
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get('addEnv');
    if (!raw) return;
    try {
      const cfg = JSON.parse(atob(raw));
      if (cfg.relayUrl) {
        const current = getEnvironments();
        const envId = cfg.id || `env_${Date.now()}`;
        if (!current.find(e => e.relayUrl === cfg.relayUrl)) {
          saveEnvironments([...current, { id: envId, label: cfg.label || cfg.relayUrl, relayUrl: cfg.relayUrl, token: cfg.token || undefined, maxSessions: 6 }]);
        }
        // Also register as relay so relayConns has it — prevents cross-env fallback to PRIMARY
        const token = localStorage.getItem(PASS_KEY) || '';
        addRelay({ id: envId, url: cfg.relayUrl, token: cfg.token || token, label: cfg.label });
      }
    } catch {}
    const url = new URL(window.location.href);
    url.searchParams.delete('addEnv');
    window.history.replaceState({}, '', url.toString());
  }, []);

  // Persist selected session across page refreshes (same tab)
  useEffect(() => {
    if (selectedSession) sessionStorage.setItem('morph-selected-session', JSON.stringify(selectedSession));
    else sessionStorage.removeItem('morph-selected-session');
  }, [selectedSession?.id]);

  // When a session is selected, load from cache instantly, then subscribe for live updates
  useEffect(() => {
    if (!selectedSession) return;

    // ── Panel: pure PTY relay ── No session concept. Subscribe to TTY, show what terminal shows.
    if (isTTYId(selectedSession.id)) {
      const tty = parseTTYId(selectedSession.id);
      const ttyKey = selectedSession.id;
      let cancelled = false;
      liveSessionIdRef.current = ttyKey;
      setSessionIsProcessing(false);
      setSessionMessages([]);

      // Instant display from preload cache (relay pushed JSONL before tap)
      const preloaded = getPreloadedMessages(tty);
      if (preloaded.length) {
        setSessionMessages(preloaded);
      } else {
        // Fallback: show textPreview as placeholder while subscribe-tty delivers PTY buffer
        const initPreview = (selectedSession as any).textPreview;
        if (initPreview) {
          const uid = `init_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          setSessionMessages([{ id: uid, role: 'agent' as const, type: 'pty' as const, content: initPreview, ts: Date.now() }]);
        }
      }

      // Subscribe for live output
      // Flow: preload (instant) → subscribe-tty (dedup) → live PTY/JSONL (append)
      const hadPreload = preloaded.length > 0;
      const onPtyMsg = (msg: Message) => {
        if (cancelled || liveSessionIdRef.current !== ttyKey) return;
        if (msg.type === 'pty' && !msg.content.trim()) return;

        setSessionMessages(prev => {
          // Batch refresh: skip if preload already showing identical data
          if ((msg as any)._batch) {
            if (hadPreload && prev.length > 0) return prev;
            return [msg];
          }
          // JSONL message arrived: replace any PTY placeholder
          if (msg.type !== 'pty' && prev.some(m => m.type === 'pty')) {
            return [...prev.filter(m => m.type !== 'pty'), msg];
          }
          // Append PTY chunks to single terminal buffer message
          if (msg.type === 'pty') {
            const lastIdx = prev.length - 1;
            if (lastIdx >= 0 && prev[lastIdx].type === 'pty') {
              const next = [...prev];
              next[lastIdx] = { ...prev[lastIdx], content: prev[lastIdx].content + msg.content, ts: msg.ts };
              return next;
            }
          }
          return [...prev, msg];
        });
        if (msg.role === 'agent' || msg.type === 'tool' || msg.type === 'thinking') setSessionIsProcessing(true);
        if (msg.type === 'status' && (msg.content.includes('done') || msg.content.includes('exit'))) setSessionIsProcessing(false);
        clearTimeout(sessionIdleTimer.current);
        sessionIdleTimer.current = setTimeout(() => setSessionIsProcessing(false), 30000);
      };
      const unsub = subscribeTTY(tty, onPtyMsg);

      return () => { cancelled = true; unsub(); };
    }

    // CRITICAL: hydrate relay mapping before any network calls — prevents cross-env leak
    if (selectedSession.envId && selectedSession.envId !== 'workspace') {
      registerSession(selectedSession.id, selectedSession.envId);
    }
    liveSessionIdRef.current = selectedSession.id; // reset live ID on new session open
    setSessionIsProcessing(false);
    clearTimeout(sessionIdleTimer.current);
    // Instant load from cache, then always refetch for freshness
    const cached = sessionCache.current.get(selectedSession.id);
    if (cached) setSessionMessages(cached);
    const token = selectedSession.relayToken || localStorage.getItem('morph-auth') || '';
    const base = selectedSession.relayUrl || '';
    const cwdParam = selectedSession.project ? `&cwd=${encodeURIComponent(selectedSession.project)}` : '';
    const abortCtrl = new AbortController();
    // Stale-while-revalidate: fresh cache (< 60s) → defer fetch off critical path
    const HISTORY_TTL = 60_000;
    const cacheTs = sessionCacheTs.current.get(selectedSession.id);
    const freshCache = !!cacheTs && Date.now() - cacheTs < HISTORY_TTL;
    let idleCbHandle: number | ReturnType<typeof setTimeout> | null = null;
    const doFetch = () => {
      fetch(`${base}/v2/claude/history/${selectedSession.id}?limit=50${cwdParam}`, { headers: { 'Authorization': `Bearer ${token}` }, signal: abortCtrl.signal })
        .then(r => r.json())
        .then(d => {
          const uid = () => `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          const msgs = (d.messages || []).map((m: any) => ({
            id: uid(), role: m.role, type: m.type, content: m.content, name: m.name,
            ts: m.ts ? new Date(m.ts).getTime() : Date.now(),
          }));
          setSessionMessages(prev => [...msgs, ...prev.filter(m => m.pending)]);
          sessionCache.current.set(selectedSession.id, msgs);
          sessionCacheTs.current.set(selectedSession.id, Date.now());
        })
        .catch(() => {});
    };
    if (freshCache) {
      idleCbHandle = typeof requestIdleCallback !== 'undefined'
        ? requestIdleCallback(doFetch, { timeout: 5000 })
        : setTimeout(doFetch, 100);
    } else {
      doFetch();
    }
    // Subscribe socket for live updates
    let displayRefreshed = false;
    const onSessionMsg = (msg: Message) => {
      setSessionMessages(prev => {
        // Streaming: update last agent text in-place
        if (msg.role === 'agent' && msg.type === 'text') {
          const lastIdx = prev.length - 1;
          if (lastIdx >= 0 && prev[lastIdx].role === 'agent' && prev[lastIdx].type === 'text') {
            const next = [...prev];
            next[lastIdx] = { ...next[lastIdx], content: msg.content };
            return next;
          }
        }
        // Dedup user echo: optimistic add (line 3677) + server echo would duplicate.
        // Match by id, or by (role+type+content, ts within 60s) → replace, don't append.
        if (msg.role === 'user' && msg.type === 'text') {
          const idx = prev.findIndex(m => m.id === msg.id || (m.role === 'user' && m.type === 'text' && m.content === msg.content && Math.abs((m.ts || 0) - (msg.ts || 0)) < 60_000));
          if (idx !== -1) {
            const next = [...prev];
            next[idx] = { ...next[idx], id: msg.id, pending: false, ts: msg.ts };
            return next;
          }
        }
        return [...prev, msg];
      });
      // Track processing state for other sessions (mirrors main session logic)
      if (msg.role === 'agent' || msg.type === 'tool' || msg.type === 'thinking') setSessionIsProcessing(true);
      if (msg.type === 'status' && msg.content.includes('done')) setSessionIsProcessing(false);
      if (msg.type === 'status' && msg.content.includes('exit')) setSessionIsProcessing(false);
      if (msg.type === 'error') setSessionIsProcessing(false);
      // Detect compaction from status messages
      if (msg.type === 'status' && /compact/i.test(msg.content)) {
        setSessionIsCompacting(true);
        if (sessionCompactTimer.current) clearTimeout(sessionCompactTimer.current);
        sessionCompactTimer.current = setTimeout(() => setSessionIsCompacting(false), 8000);
      }
      clearTimeout(sessionIdleTimer.current);
      sessionIdleTimer.current = setTimeout(() => setSessionIsProcessing(false), 30000);
      // After first agent response, generate title via Haiku if missing
      if (!displayRefreshed && msg.role === 'agent' && msg.type === 'text') {
        displayRefreshed = true;
        const titleToken = selectedSession.relayToken || localStorage.getItem('morph-auth') || '';
        const titleBase = selectedSession.relayUrl || '';
        fetch(`${titleBase}/v2/claude/title`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${titleToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: selectedSession.id }),
        })
          .then(r => r.json())
          .then(d => {
            if (d.title) setSelectedSession(prev => prev ? { ...prev, display: d.title } : prev);
          })
          .catch(() => {});
      }
    };
    subscribeSessionMessages(selectedSession.id, onSessionMsg);
    // Pre-fetch alive status; hydrate liveSessionIdRef from any existing resumed process
    fetch(`${base}/v2/claude/active`, { headers: { 'Authorization': `Bearer ${token}` } })
      .then(r => r.json())
      .then(d => {
        const sid = selectedSession.id;
        const sessions: any[] = d.sessions || [];
        // Find most recently started process that is (or was resumed from) this session
        const resumed = sessions
          .filter((s: any) => (s.resumedFrom === sid || s.id === sid) && s.alive)
          .sort((a: any, b: any) => b.startedAt - a.startedAt)[0];
        if (resumed) {
          liveSessionIdRef.current = resumed.id;
          sessionAliveCache.current.set(resumed.id, { alive: true, ts: Date.now() });
          // Register resumed process to the same relay — prevents cross-env leak
          if (resumed.id !== sid && selectedSession.envId && selectedSession.envId !== 'workspace') {
            registerSession(resumed.id, selectedSession.envId);
          }
          // Re-subscribe to the live process ID so we receive its output
          if (resumed.id !== sid) subscribeSessionMessages(resumed.id, onSessionMsg);
        } else {
          sessionAliveCache.current.set(sid, { alive: false, ts: Date.now() });
        }
      })
      .catch(() => {});
    return () => {
      abortCtrl.abort();
      if (idleCbHandle !== null) {
        typeof cancelIdleCallback !== 'undefined'
          ? cancelIdleCallback(idleCbHandle as number)
          : clearTimeout(idleCbHandle as ReturnType<typeof setTimeout>);
      }
      unsubscribeSessionMessages();
      clearTimeout(sessionIdleTimer.current);
      if (sessionCompactTimer.current) clearTimeout(sessionCompactTimer.current);
    };
  }, [selectedSession?.id]);

  // Keep sessionCache in sync so re-entry shows latest messages
  useEffect(() => {
    if (selectedSession && sessionMessages.length > 0) {
      sessionCache.current.set(selectedSession.id, sessionMessages);
      sessionCacheTs.current.set(selectedSession.id, Date.now());
    }
  }, [sessionMessages, selectedSession?.id]);

  useEffect(() => {
    if (!authed) return;
    const MAX_MESSAGES = 500;
    const unsub1 = onMessage((msg) => {
      setMessages(prev => {
        // If this is a confirmation of a pending message, update it in-place
        if (msg.role === 'user' && msg.pending === false) {
          const idx = prev.findIndex(m => m.id === msg.id && m.pending);
          if (idx !== -1) {
            const next = [...prev];
            next[idx] = { ...next[idx], pending: false };
            return next;
          }
          return prev; // already confirmed or not found
        }
        // Streaming: update last agent text message in-place (partial messages)
        if (msg.role === 'agent' && msg.type === 'text') {
          const lastIdx = prev.length - 1;
          if (lastIdx >= 0 && prev[lastIdx].role === 'agent' && prev[lastIdx].type === 'text') {
            const next = [...prev];
            next[lastIdx] = { ...next[lastIdx], content: msg.content };
            return next;
          }
        }
        const next = [...prev, msg];
        return next.length > MAX_MESSAGES ? next.slice(-MAX_MESSAGES) : next;
      });
      if (msg.role === 'agent' || msg.type === 'tool' || msg.type === 'thinking') setIsProcessing(true);
      // Only stop processing on explicit done/exit signals
      if (msg.type === 'status' && msg.content.includes('done')) setIsProcessing(false);
      if (msg.type === 'status' && msg.content.includes('exit')) setIsProcessing(false);
      if (msg.type === 'error') setIsProcessing(false);
      // Detect compaction from status messages (belt-and-suspenders — relay also emits claude-compact)
      if (msg.type === 'status' && /compact/i.test(msg.content)) {
        setIsCompacting(true);
        if (compactTimer.current) clearTimeout(compactTimer.current);
        compactTimer.current = setTimeout(() => setIsCompacting(false), 8000);
      }
      // Fallback: 30s idle timeout
      clearTimeout(idleTimer.current);
      idleTimer.current = setTimeout(() => setIsProcessing(false), 30000);
    });
    const unsub2 = onState((s) => { setConnState(s); noteWS(s); });
    // Seed initial WS state into health module on first mount
    noteWS(getState());
    // Offline notification: fire once when relay stays unreachable for 8s
    let offlineTimer: ReturnType<typeof setTimeout> | null = null;
    let wasOfflineNotified = false;
    const unsub2b = onState((s) => {
      if (s === 'connected') {
        if (offlineTimer) { clearTimeout(offlineTimer); offlineTimer = null; }
        wasOfflineNotified = false;
      } else if (!wasOfflineNotified) {
        if (!offlineTimer) {
          offlineTimer = setTimeout(() => {
            wasOfflineNotified = true;
            // Browser notification
            if (Notification.permission === 'granted') {
              new Notification('Morph', { body: 'Mac is offline', icon: '/icon-192-v4.png', tag: 'morph-offline' });
            }
          }, 8000);
        }
      }
    });
    const unsub3 = onCompact(() => {
      setIsCompacting(true);
      if (compactTimer.current) clearTimeout(compactTimer.current);
      compactTimer.current = setTimeout(() => setIsCompacting(false), 8000);
    });
    connect();
    return () => { unsub1(); unsub2(); unsub2b(); unsub3(); clearTimeout(idleTimer.current); if (compactTimer.current) clearTimeout(compactTimer.current); };
  }, [authed]);

  const [terminalVisible, setTerminalVisible] = useState(false);
  const [terminalHeight, setTerminalHeight] = useState(40); // percentage
  const [hasNew, setHasNew] = useState(false);
  const [inputBarHeight, setInputBarHeight] = useState(84);
  const prevCount = useRef(0);
  const dragging = useRef(false);
  const hasMoved = useRef(false);
  const latestClientY = useRef(0);
  const dragStartY = useRef(0);
  const dragStartH = useRef(40);
  const dragCurrentH = useRef(40);
  const rafPending = useRef(false);
  const terminalDivRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (messages.length > prevCount.current && !terminalVisible && isProcessing) setHasNew(true);
    prevCount.current = messages.length;
  }, [messages.length, terminalVisible, isProcessing]);

  useEffect(() => { if (!isProcessing) setHasNew(false); }, [isProcessing]);

  // Capture input bar height when attach menu opens — avoids getBoundingClientRect during render
  useEffect(() => {
    if (mainFlow.attachMenu && inputBarRef.current) {
      setInputBarHeight(inputBarRef.current.offsetHeight);
    }
  }, [mainFlow.attachMenu]);

  const toggleTerminal = () => { setTerminalVisible(v => !v); setHasNew(false); };

  const handleTab = (t: string) => { setTab(t); setCurrentTab(t); try { localStorage.setItem('morph-tab', t); } catch {} if (t === 'config') { setTerminalVisible(false); setHasVisitedConfig(true); } if (t === 'inbox') setHasVisitedInbox(true); };

  const handleSend = useCallback((text: string) => {
    if (text === '/clear') { setMessages([]); setIsProcessing(false); clearSession(); mainFlow.clearPending(); return; }
    if (selectedSession) {
      const envId = selectedSession.envId || 'workspace';
      mainFlow.handleSend(`[ctx: ${selectedSession.display} · ${envId} · ${selectedSession.id.slice(0, 8)}]\n${text}`);
    } else {
      mainFlow.handleSend(text);
      setTerminalVisible(true); // auto-expand terminal so user sees the response
    }
  }, [selectedSession, mainFlow]);

  if (!authed) return <PasswordGate onAuth={() => setAuthed(true)} />;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', maxWidth: 600, margin: '0 auto', width: '100%' }}>
      {/* Offline / reconnecting / API-fail / SW-fail banner.
          Mount when WS is down OR diagnose() finds an issue (API 4xx/5xx, SW reg fail). */}
      <BannerGate connState={connState} />
      <UpdateToast />

      {/* File preview modal — mounted via window.__morphOpenFilePreview by FilePathLink taps */}
      <FilePreviewModal state={filePreview} onClose={() => setFilePreview(null)} />
      {filePreviewLoading && !filePreview && createPortal(
        <div data-testid="file-preview-loading" style={{
          position: 'fixed', inset: 0, zIndex: 99999,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'rgba(0,0,0,0.4)',
          color: 'var(--text-secondary)', fontFamily: 'Menlo, monospace', fontSize: 13,
        }}>loading…</div>,
        document.body,
      )}

      {/* Content area — tab-specific, always full height */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', position: 'relative' }}>
        {/* Canvas view */}
        <div data-testid="canvas-view" style={{ flex: 1, display: tab === 'canvas' ? 'flex' : 'none', position: 'relative' }}>
          {/* Usage widget — top right */}
          <UsageWidget />
          {/* Session cards — floating overlay */}
          <SessionCards
            onSelect={(sid, display, relayUrl, relayToken, project, envId, textPreview) => {
              setSessionMessages(sessionCache.current.get(sid) || []);
              sessionSendQueue.current = [];
              sessionSendBusy.current = false;
              setSelectedSession({ id: sid, display: display || sid.slice(0, 8), relayUrl, relayToken, project, envId, textPreview } as any);
            }}
            onNewSession={(envId, relayUrl, relayToken) => {
              // Use FIXED_SESSION_ID so phone always routes through terminal wrapper
              const sid = FIXED_SESSION_ID;
              if (envId !== 'workspace') registerSession(sid, envId);
              // Bust session cache so returning to canvas shows the new session immediately
              envSessionsCache.clear();
              setSessionMessages([]);
              liveSessionIdRef.current = null;
              sessionSendQueue.current = [];
              sessionSendBusy.current = false;
              setSelectedSession({ id: sid, display: 'Terminal', relayUrl, relayToken, envId, isNew: true });
            }}
          />
          {/* Canvas iframe — fills full area */}
          <div style={{ flex: 1, position: 'relative', backgroundColor: 'var(--bg-primary)' }}>
            {!canvasLoaded && (
              <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: 'var(--bg-primary)', zIndex: 1 }}>
                <div style={{ width: 120, height: 2, borderRadius: 1, backgroundColor: 'var(--bg-input)', overflow: 'hidden' }}>
                  <div style={{ width: '40%', height: '100%', backgroundColor: 'var(--bar-fill)', borderRadius: 1, animation: 'canvasLoad 1.2s ease-in-out infinite' }} />
                </div>
                <style>{`@keyframes canvasLoad { 0% { transform: translateX(-120%); } 100% { transform: translateX(300%); } }`}</style>
              </div>
            )}
            {canvasIframeMounted && <iframe src={`/canvas.html?v=${BUILD_TS}`} onLoad={() => setCanvasLoaded(true)} style={{ width: '100%', height: '100%', border: 'none', backgroundColor: 'var(--bg-primary)', willChange: 'transform' }} sandbox="allow-scripts allow-same-origin" />}
          </div>
        </div>

        {/* Inbox content — unified Asks + Drafts; lazy-mounted on first visit (perf #1) */}
        {hasVisitedInbox && <div style={{ flex: 1, display: tab === 'inbox' ? 'flex' : 'none', overflow: 'hidden', flexDirection: 'column' }}>
          <InboxTab keyboardOpen={keyboardOpen} />
        </div>}

        {/* Config content — lazy-mounted: only rendered after first visit */}
        {hasVisitedConfig && <div style={{ flex: 1, display: tab === 'config' ? 'flex' : 'none', overflow: 'hidden', flexDirection: 'column' }}>
          <ConfigTab connState={connState} />
        </div>}

        {/* Origin Terminal — always on top of Canvas UI */}
        <div ref={terminalDivRef} style={{
          position: 'absolute', left: 0, right: 0, bottom: 0, zIndex: 10,
          height: `${terminalHeight}%`,
          transform: terminalVisible ? 'translateY(0)' : 'translateY(100%)',
          transition: dragging.current ? 'none' : 'transform 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
          willChange: 'transform',
          display: 'flex', flexDirection: 'column',
          backgroundColor: 'var(--bg-secondary)',
          borderTopLeftRadius: 12, borderTopRightRadius: 12,
          boxShadow: terminalVisible ? '0 -4px 20px rgba(0,0,0,0.5)' : 'none',
        }}>
          {/* Drag handle bar — drag to resize, tap to collapse */}
          <div
            onClick={(e) => { if (!hasMoved.current) toggleTerminal(); }}
            onTouchStart={(e) => {
              dragging.current = true;
              hasMoved.current = false;
              dragStartY.current = e.touches[0].clientY;
              latestClientY.current = e.touches[0].clientY;
              const domH = parseFloat(terminalDivRef.current?.style.height ?? '') || terminalHeight;
              dragStartH.current = domH;
              dragCurrentH.current = domH;
            }}
            onTouchMove={(e) => {
              if (!dragging.current) return;
              hasMoved.current = true;
              latestClientY.current = e.touches[0].clientY;
              if (rafPending.current) return;
              rafPending.current = true;
              requestAnimationFrame(() => {
                rafPending.current = false;
                const containerH = (window.innerHeight || document.documentElement.clientHeight || 600);
                const dy = dragStartY.current - latestClientY.current;
                const newH = Math.max(5, Math.min(95, dragStartH.current + (dy / containerH * 100)));
                dragCurrentH.current = newH;
                if (terminalDivRef.current) terminalDivRef.current.style.height = `${newH}%`;
              });
            }}
            onTouchEnd={() => {
              const h = dragCurrentH.current;
              if (hasMoved.current) {
                if (h < 8) { setTerminalVisible(false); }
                else { setTerminalHeight(h); }
              }
              dragging.current = false;
            }}
            style={{
              display: 'flex', justifyContent: 'center', alignItems: 'center',
              padding: '10px 0 6px', cursor: 'grab', flexShrink: 0, touchAction: 'none',
              backgroundColor: 'var(--bg-hover)', borderBottom: '1px solid var(--border)',
            }}
          >
            <div style={{ width: 40, height: 5, borderRadius: 3, backgroundColor: 'var(--scrollbar-thumb)' }} />
          </div>
          <div style={{ flex: '1 1 0', minHeight: 0, position: 'relative', display: 'flex', flexDirection: 'column' }}>
            <TerminalOverlay messages={messages} visible={true} />
            <PermissionBanner messages={messages} sessionId={FIXED_SESSION_ID} />
            {/* ESC — floating overlay at bottom-right of terminal */}
            {(() => { const w = isCompacting ? 'compacting...' : isProcessing ? IDLE_WORDS[Math.floor(Date.now() / 4000) % IDLE_WORDS.length] : 'idle'; return (
            <div style={{
              position: 'absolute', bottom: 4, right: 8,
              display: 'flex', alignItems: 'center', gap: 6,
              pointerEvents: 'none',
            }}>
              <span data-testid={isCompacting ? 'session-status-compacting' : 'session-status-other'} style={{ color: isCompacting ? '#5e5ce6' : 'var(--text-tertiary)', fontSize: 11, fontFamily: 'Menlo, monospace', fontWeight: isCompacting ? 700 : 400 }}>
                {w}
              </span>
              <button tabIndex={-1} onPointerDown={(e) => { e.preventDefault(); interrupt(); }} style={{
                padding: '3px 10px', borderRadius: 5, cursor: 'pointer', flexShrink: 0,
                border: isProcessing ? '1px solid var(--danger-border)' : '1px solid var(--border)',
                backgroundColor: isProcessing ? 'var(--danger-bg)' : 'var(--bg-elevated)',
                color: isProcessing ? 'var(--danger)' : 'var(--text-tertiary)', fontSize: 11, fontFamily: 'Menlo, monospace',
                pointerEvents: 'auto', touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' as any,
              }}>ESC</button>
            </div>
            ); })()}
          </div>
        </div>
      </div>

      {/* Shared InputBar — keep mounted to preserve draft text; hidden when session terminal is open */}
      <div ref={inputBarRef} style={selectedSession ? { display: 'none' } : undefined}>
        <InputBar
          onSend={handleSend} onStop={interrupt}
          isProcessing={isProcessing} connected={connState === 'connected'}
          terminalVisible={terminalVisible} onToggleTerminal={toggleTerminal}
          hasNew={hasNew} onAttach={mainFlow.toggleAttach} onSketch={() => mainFlow.setSketchOpen(true)}
          pendingSketch={mainFlow.pendingSketch ? mainFlow.pendingSketch.dataUrl : null}
          pendingFile={mainFlow.pendingFile ? (mainFlow.pendingFile.isImage ? 'image' : 'file') : null}
          onClearPending={mainFlow.clearPending}
          keyboardOpen={keyboardOpen}
          isUploading={mainFlow.isUploading}
          storageKey="morph-draft-main"
        />
      </div>
      {/* 2026-05-29: keep the TabBar mounted while the keyboard is open. It used
          to unmount on keyboardOpen, so focusing a reject/ask field made the
          bottom nav vanish ("底部菜单栏被挤掉"). #root is resized to the visual
          viewport (index.html) when the keyboard opens, so a flexShrink:0 bar at
          the column bottom stays visible right above the keyboard — not squeezed
          off. Only hidden inside a full-screen session terminal. */}
      {/* In-flow bar; HIDDEN while the keyboard is up (kbHidden) so it can never
          float above the keyboard on this iOS (no position trick survives clamp). */}
      {!selectedSession && <TabBar tab={tab} onTab={handleTab} kbHidden={keyboardOpen} />}
      {/* Attach menu — frosted glass popup with Framer Motion */}
      <AnimatePresence>
        {mainFlow.attachMenu && (<>
          <motion.div
            key="attach-backdrop"
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            onClick={() => mainFlow.setAttachMenu(false)}
            style={{ position: 'fixed', inset: 0, zIndex: 998 }}
          />
          <motion.div
            key="attach-menu"
            initial={{ scale: 0.3, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.3, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 500, damping: 25 }}
            style={{
              position: 'absolute',
              bottom: inputBarHeight + (keyboardOpen ? 8 : 36),
              left: 12, zIndex: 999,
              backgroundColor: 'var(--bg-elevated)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
              borderRadius: 14, padding: '4px 0', minWidth: 200,
              boxShadow: '0 8px 40px rgba(0,0,0,0.6)', border: '1px solid var(--border)',
              transformOrigin: 'bottom left',
            }}
          >
            {[
              { label: 'Add Photo', icon: (<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/></svg>), action: () => mainFlow.uploadFile('image/*') },
              { label: 'Attach File', icon: (<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/></svg>), action: () => mainFlow.uploadFile('.pdf,.md,.txt,.csv,.json,.py,.js,.ts,.jsx,.tsx') },
              { label: 'Sketch', icon: (<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M17 3a2.85 2.85 0 114 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>), action: () => { mainFlow.setAttachMenu(false); mainFlow.setSketchOpen(true); } },
            ].map((item, i) => (
              <motion.div key={item.label}
                initial={{ opacity: 0, x: -10 }} animate={{ opacity: 1, x: 0 }}
                transition={{ delay: i * 0.06, type: 'spring', stiffness: 400, damping: 20 }}
              >
                {i > 0 && <div style={{ height: 1, backgroundColor: 'var(--bg-input)', margin: '0 12px' }} />}
                <button tabIndex={-1} onClick={item.action} style={{
                  display: 'flex', alignItems: 'center', gap: 12, width: '100%',
                  padding: '11px 16px', border: 'none', cursor: 'pointer', borderRadius: 0,
                  backgroundColor: 'transparent', color: 'var(--text-primary)',
                  fontSize: 15, textAlign: 'left', fontFamily: '-apple-system, system-ui, sans-serif',
                }}><span style={{ color: 'var(--text-secondary)', display: 'flex' }}>{item.icon}</span> {item.label}</button>
              </motion.div>
            ))}
          </motion.div>
        </>)}
      </AnimatePresence>
      {mainFlow.sketchOpen && createPortal(
        <Sketch onInsert={mainFlow.handleSketchInsert} onClose={() => mainFlow.setSketchOpen(false)} />,
        document.body
      )}

      {/* Session Terminal — slides in from right, swipe back to dismiss */}
      <AnimatePresence>
        {selectedSession && (
          <SessionTerminal
            session={selectedSession}
            messages={sessionMessages}
            isProcessing={sessionIsProcessing}
            isCompacting={sessionIsCompacting || isCompacting}
            onBack={() => { envSessionsCache.clear(); setSelectedSession(null); }}
            onInterrupt={() => interruptSession(liveSessionIdRef.current || selectedSession.id)}
            onRawKey={isTTYId(selectedSession.id) ? (key: string) => sendRawKeyToTTY(parseTTYId(selectedSession.id), key) : undefined}
            onSend={async (text) => {
              // TTY-based session: send via direct-send { tty, message }.
              // Bug-B fix (2026-05-26): previously relied on natural PTY echo
              // for visual feedback. When the agent is mid-tool-call the PTY
              // can be silent for seconds-to-minutes, so a user's queued input
              // would just vanish from the UI. We now optimistically add a
              // pending=true user message so they always see what they sent;
              // the eventual PTY echo will still arrive and render through
              // parsePtySegments — visible duplication (opacity-0.5 optimistic
              // vs opacity-1.0 echo) is acceptable + strictly better than the
              // invisible-queue regression. Skip the optimistic add for
              // /clear and bare control sequences.
              if (isTTYId(selectedSession.id)) {
                if (text === '/clear') {
                  // Clear local + forward to terminal
                  setSessionMessages([]);
                  sessionCache.current.delete(selectedSession.id);
                  setSessionIsProcessing(false);
                }
                const tty = parseTTYId(selectedSession.id);
                if (text && text !== '/clear' && !/^[\x00-\x1f]+$/.test(text)) {
                  // 2026-05-28 dual-emit (post env-var fix): outbox enqueues
                  // the text only; outbox.attempt fires `sendToTTY(tty, text,
                  // uuid)` + `sendToTTY(tty, '\r')` as two separate frames per
                  // attempt. The bare '\r' is a discrete key event for CC TUI
                  // — empirically more reliable than embedded '\r' in the
                  // pasted text. Suggested-input误commit risk is mooted by
                  // CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false (~/.zshrc).
                  const entry = outbox.enqueue(tty, text);
                  setSessionMessages(prev => [
                    ...prev,
                    { id: entry.uuid, role: 'user', type: 'text', content: text, ts: Date.now(), pending: true } as any,
                  ]);
                } else if (text === '/clear') {
                  // /clear was already handled above; nothing else to do.
                } else {
                  // Control sequences — bypass the outbox (no need for durable
                  // retry on raw key presses).
                  sendToTTY(tty, text);
                }
                setSessionIsProcessing(true);
                return;
              }
              if (text === '/clear') {
                setSessionMessages([]);
                sessionCache.current.delete(selectedSession.id);
                setSessionIsProcessing(false);
                return;
              }
              // Show user message immediately
              const msgId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
              setSessionMessages(prev => [...prev, { id: msgId, role: 'user', type: 'text', content: text, ts: Date.now(), pending: true }]);

              // Capture session snapshot for the queued closure
              const snapSession = selectedSession;

              const doSend = async () => {
                const _DEBUG_NEW_SESSION = false;
                const _log = (s: string) => { if (_DEBUG_NEW_SESSION) console.log(`[new-session] ${s}`); };
                try {
                  const liveId = liveSessionIdRef.current || snapSession.id;
                  const token = snapSession.relayToken || localStorage.getItem('morph-auth') || '';
                  const base = snapSession.relayUrl || '';

                  // SAFETY: ensure relay mapping exists before sending — prevents cross-env leak
                  if (snapSession.envId && snapSession.envId !== 'workspace') {
                    registerSession(liveId, snapSession.envId);
                    registerSession(snapSession.id, snapSession.envId);
                  }

                  _log(`doSend start | isNew=${snapSession.isNew} | liveId=${liveId} | snapId=${snapSession.id} | base=${base} | text=${text.slice(0,40)}`);

                  if (snapSession.isNew) {
                    _log(`NEW PATH → sendToSession(${snapSession.id})`);
                    await sendToSession(snapSession.id, text);
                    _log(`NEW PATH → sendToSession OK`);
                    liveSessionIdRef.current = snapSession.id;
                    sessionAliveCache.current.set(snapSession.id, { alive: true, ts: Date.now(), terminal: snapSession.id === FIXED_SESSION_ID });
                    setSelectedSession(prev => prev ? { ...prev, isNew: false } : prev);
                    _log(`NEW PATH → isNew cleared, liveId set`);
                  } else {
                  const ALIVE_TTL = 5_000;
                  const TERMINAL_ALIVE_TTL = 30_000; // terminal wrapper sessions are long-lived
                  const cachedAlive = sessionAliveCache.current.get(liveId);
                  const aliveFast = cachedAlive && Date.now() - cachedAlive.ts < (cachedAlive.terminal ? TERMINAL_ALIVE_TTL : ALIVE_TTL) && cachedAlive.alive;
                  _log(`EXISTING PATH | aliveFast=${!!aliveFast} | cachedAlive=${JSON.stringify(cachedAlive)}`);
                  if (aliveFast) {
                    _log(`ALIVE FAST → sendToSession(${liveId})`);
                    await sendToSession(liveId, text);
                  } else {
                    _log(`CHECKING /active for liveId=${liveId}`);
                    const checkRes = await fetch(`${base}/v2/claude/active`, { headers: { 'Authorization': `Bearer ${token}` } });
                    const checkData = await checkRes.json();
                    const alive = (checkData.sessions || []).find((s: any) => s.id === liveId && s.alive);
                    _log(`/active result: alive=${!!alive} terminal=${alive?.terminal} | sessions=${JSON.stringify(checkData.sessions?.map((s:any)=>s.id))}`);
                    if (alive) {
                      sessionAliveCache.current.set(liveId, { alive: true, ts: Date.now(), terminal: !!alive.terminal });
                      _log(`ALIVE → sendToSession(${liveId})`);
                      await sendToSession(liveId, text);
                    } else {
                      _log(`DEAD → resumeSession(${snapSession.id})`);
                      const newSid = await resumeSession(snapSession.id, text);
                      _log(`RESUMED → newSid=${newSid}`);
                      liveSessionIdRef.current = newSid;
                      sessionAliveCache.current.set(newSid, { alive: true, ts: Date.now() });
                      if (newSid !== snapSession.id) {
                        _log(`SID CHANGED → subscribing to ${newSid}`);
                        // Register new SID to same relay — prevents cross-env leak
                        if (snapSession.envId && snapSession.envId !== 'workspace') {
                          registerSession(newSid, snapSession.envId);
                        }
                        subscribeSessionMessages(newSid, (msg) => {
                          setSessionMessages(prev => {
                            if (msg.role === 'agent' && msg.type === 'text') {
                              const lastIdx = prev.length - 1;
                              if (lastIdx >= 0 && prev[lastIdx].role === 'agent' && prev[lastIdx].type === 'text') {
                                const next = [...prev];
                                next[lastIdx] = { ...next[lastIdx], content: msg.content };
                                return next;
                              }
                            }
                            if (msg.role === 'user' && msg.type === 'text') {
                              const idx = prev.findIndex(m => m.id === msg.id || (m.role === 'user' && m.type === 'text' && m.content === msg.content && Math.abs((m.ts || 0) - (msg.ts || 0)) < 60_000));
                              if (idx !== -1) {
                                const next = [...prev];
                                next[idx] = { ...next[idx], id: msg.id, pending: false, ts: msg.ts };
                                return next;
                              }
                            }
                            return [...prev, msg];
                          });
                        });
                      }
                    }
                  }
                  } // end else (!isNew)
                  _log(`DONE → confirming sent`);
                  setSessionMessages(prev => prev.map(m => m.id === msgId ? { ...m, pending: false } : m));
                } catch (err: any) {
                  _log(`ERROR → ${(err as Error).message}`);
                  setSessionMessages(prev => [...prev, { id: `${Date.now()}`, role: 'system', type: 'error', content: (err as Error).message || 'Send failed', ts: Date.now() }]);
                }
              };

              // Serialize sends — prevents concurrent resume race when session is dead
              sessionSendQueue.current.push(doSend);
              if (!sessionSendBusy.current) {
                sessionSendBusy.current = true;
                while (sessionSendQueue.current.length > 0) {
                  const fn = sessionSendQueue.current.shift()!;
                  await fn();
                }
                sessionSendBusy.current = false;
              }
            }}
            keyboardOpen={keyboardOpen}
          />
        )}
      </AnimatePresence>

      {/* Add to Home Screen nudge — shown once in Safari browser (not standalone PWA) */}
      {(() => {
        const isSafari = /iphone|ipad/i.test(navigator.userAgent) && !(window.navigator as any).standalone;
        const dismissed = localStorage.getItem('morph-a2hs-dismissed');
        if (!isSafari || dismissed) return null;
        return (
          <div style={{
            position: 'fixed', bottom: 0, left: 0, right: 0, zIndex: 9999,
            background: 'var(--bg-elevated)', backdropFilter: 'blur(12px)',
            borderTop: '1px solid var(--border-strong)',
            padding: '14px 16px', paddingBottom: 'max(14px, env(safe-area-inset-bottom))',
            display: 'flex', alignItems: 'flex-start', gap: 12,
          }}>
            <div style={{ flex: 1 }}>
              <div style={{ color: 'var(--text-primary)', fontSize: 14, fontWeight: 600, marginBottom: 3 }}>Add Morph to Home Screen</div>
              <div style={{ color: 'var(--text-secondary)', fontSize: 12, lineHeight: '16px' }}>
                Tap <svg style={{ display: 'inline', verticalAlign: 'middle', margin: '0 2px' }} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#888" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2v13M7 7l5-5 5 5"/><path d="M3 17v3a1 1 0 001 1h16a1 1 0 001-1v-3"/></svg> Share, then "Add to Home Screen" for a better experience.
              </div>
            </div>
            <button onClick={() => { localStorage.setItem('morph-a2hs-dismissed', '1'); window.location.reload(); }} style={{
              background: 'none', border: 'none', color: 'var(--text-tertiary)', fontSize: 20, cursor: 'pointer',
              padding: '0 4px', lineHeight: 1, flexShrink: 0,
            }}>×</button>
          </div>
        );
      })()}
    </div>
  );
}
