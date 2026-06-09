import React, { useRef, useState, useEffect, useCallback } from 'react';
import { View, Text, StyleSheet, ScrollView, Platform, TouchableOpacity } from 'react-native';
import Constants from 'expo-constants';
import { useActiveTab } from '../../lib/TabContext';

// Safe-load heavy modules — catch import errors instead of crashing
let Canvas: any = null;
let ChatPanel: any = null;
let MorphBridge: any = null;
let _useConnection: any = null;
let ComponentStore: any = null;
let promptLib: any = null;
let SpatialGrid: any = null;
let NotePad: any = null;
let _tabLoadError: string | null = null;

const isWeb = Platform.OS === 'web';

// Web direct mode: skip Canvas/Bridge entirely — chat only
if (!isWeb) {
  try {
    Canvas = require('../../components/Canvas').default;
  } catch (e: any) {
    _tabLoadError = (_tabLoadError || '') + '\nCanvas: ' + e?.message;
  }
  try {
    MorphBridge = require('../../lib/bridge').MorphBridge;
  } catch (e: any) {
    _tabLoadError = (_tabLoadError || '') + '\nBridge: ' + e?.message;
  }
}
try {
  ChatPanel = require('../../components/ChatPanel').default;
} catch (e: any) {
  _tabLoadError = (_tabLoadError || '') + '\nChatPanel: ' + e?.message;
}
try {
  _useConnection = require('../../lib/useConnection').useConnection;
} catch (e: any) {
  _tabLoadError = (_tabLoadError || '') + '\nConnectionContext: ' + e?.message;
}
try {
  SpatialGrid = require('../../components/SpatialGrid').default;
} catch (e: any) {
  _tabLoadError = (_tabLoadError || '') + '\nSpatialGrid: ' + e?.message;
}
try {
  NotePad = require('../../components/NotePad').default;
} catch (e: any) {
  _tabLoadError = (_tabLoadError || '') + '\nNotePad: ' + e?.message;
}
if (!isWeb) {
  try {
    ComponentStore = require('../../lib/store').ComponentStore;
  } catch (e: any) {
    _tabLoadError = (_tabLoadError || '') + '\nStore: ' + e?.message;
  }
  try {
    promptLib = require('../../lib/prompt');
  } catch (e: any) {
    _tabLoadError = (_tabLoadError || '') + '\nPrompt: ' + e?.message;
  }
}

// Fallback hook that returns a noop connection
function useNoopConnection() {
  return {
    connected: false,
    connectionState: 'error' as const,
    lastError: 'ConnectionContext failed to load',
    sessionId: null,
    sendMessage: () => {},
    sendInterrupt: () => {},
    onSessionMessage: () => () => {},
  };
}

const useConnection = _useConnection || useNoopConnection;

// Fallback inline pane list — used when SpatialGrid component fails to load
function InlinePaneList({ onSelectPane }: { onSelectPane: (pane: any) => void }) {
  const [panes, setPanes] = useState<any[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const fetchPanes = async () => {
      try {
        const res = await fetch('http://localhost:3001/v2/claude/layout', {
          headers: { 'Authorization': `Bearer ${process.env.EXPO_PUBLIC_MORPH_TOKEN || 'test-token'}` },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!cancelled && data.windows?.[0]?.panes) {
          setPanes(data.windows[0].panes);
        }
      } catch (e: any) {
        if (!cancelled) setError(e?.message || 'Fetch failed');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    fetchPanes();
    const interval = setInterval(fetchPanes, 5000);
    return () => { cancelled = true; clearInterval(interval); };
  }, []);

  if (loading) {
    return (
      <View style={{ padding: 40, alignItems: 'center' }}>
        <Text style={{ color: '#888' }}>Loading panes...</Text>
      </View>
    );
  }

  if (error || panes.length === 0) {
    return (
      <View style={{ padding: 40, alignItems: 'center' }}>
        <Text style={{ color: '#ff4444', marginBottom: 8 }}>{error || 'No panes found'}</Text>
        {_tabLoadError ? (
          <Text style={{ color: '#666', fontSize: 11, fontFamily: 'Menlo' }}>SpatialGrid load error:{_tabLoadError}</Text>
        ) : null}
      </View>
    );
  }

  return (
    <ScrollView style={{ padding: 16 }}>
      <Text style={{ color: '#fff', fontSize: 16, fontWeight: '600', marginBottom: 12 }}>Terminal Panes</Text>
      {panes.map((pane: any) => (
        <TouchableOpacity
          key={pane.tty}
          style={{
            backgroundColor: pane.routable ? '#1a3a5c' : '#222',
            borderRadius: 8,
            padding: 12,
            marginBottom: 8,
            opacity: pane.routable !== false ? 1 : 0.4,
          }}
          disabled={pane.routable === false}
          onPress={() => onSelectPane(pane)}
        >
          <Text style={{ color: '#fff', fontSize: 14, fontWeight: '600' }}>
            {pane.process === 'claude' ? 'Claude' : pane.process} — {pane.tty.replace('ttys', 's')}
          </Text>
          {pane.cwd ? (
            <Text style={{ color: '#888', fontSize: 12, marginTop: 2 }}>{pane.cwd.split('/').pop()}</Text>
          ) : null}
          {pane.textPreview ? (
            <Text style={{ color: '#555', fontSize: 11, marginTop: 4 }} numberOfLines={1}>{pane.textPreview.trim()}</Text>
          ) : null}
        </TouchableOpacity>
      ))}
    </ScrollView>
  );
}

export default function CanvasScreen() {
  const bridgeRef = useRef(null);
  const storeRef = useRef(!isWeb && ComponentStore ? new ComponentStore() : null);
  const componentHtmlCache = useRef(new Map<string, string>());
  const { activeTab } = useActiveTab();

  const conn = useConnection();
  const {
    connected,
    connectionState,
    lastError,
    sendMessage: rawSendMessage,
    sendInterrupt,
    onSessionMessage,
  } = conn;

  // TTY routing state
  const setTargetTTY = conn.setTargetTTY || (() => {});
  const ensureSocket = conn.ensureSocket || (() => {});
  const [selectedPane, setSelectedPane] = useState<any>(null);
  const [showGrid, setShowGrid] = useState(true);

  const [isProcessing, setIsProcessing] = useState(false);
  const [messages, setMessages] = useState<any[]>([]);
  const [pendingSketch, setPendingSketch] = useState<any>(null);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingMessagesRef = useRef<{ localId: string; wrappedText: string }[]>([]);

  // Initialize component store (native only)
  useEffect(() => {
    if (isWeb || !storeRef.current) return;
    const init = async () => {
      try {
        await storeRef.current.init();
        const components = await storeRef.current.loadAllComponents();
        for (const comp of components) {
          componentHtmlCache.current.set(comp.id, comp.html);
        }
        if (components.length > 0 && bridgeRef.current) {
          (bridgeRef.current as any).loadComponents(components);
        }
      } catch {}
    };
    init().catch(() => {});
  }, []);

  // Listen to session messages
  useEffect(() => {
    return onSessionMessage((msg: any) => {
      try {
        setMessages(prev => [...prev, msg]);

        if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
        idleTimerRef.current = setTimeout(() => setIsProcessing(false), 3000);

        // Web direct mode: no bridge dispatch, just collect messages
        if (isWeb || !bridgeRef.current) return;

        const bridge = bridgeRef.current as any;
        switch (msg.content.type) {
          case 'text': {
            const text = msg.content.text;
            const componentRegex = /```morph-component:(\S+)\n([\s\S]*?)```/g;
            let match;
            while ((match = componentRegex.exec(text)) !== null) {
              const compId = match[1];
              const compHtml = match[2].trim();
              const prevHtml = componentHtmlCache.current.get(compId);
              componentHtmlCache.current.set(compId, compHtml);
              bridge.addComponent(compId, compHtml, 'draft');
              if (storeRef.current && compHtml !== prevHtml) {
                storeRef.current.saveComponent(compId, compHtml).catch(() => {});
              }
            }
            const cleanText = text.replace(componentRegex, '').trim();
            if (cleanText) bridge.sendEvent('message', { role: msg.role, text: cleanText });
            break;
          }
          case 'tool_call_start':
          case 'tool_call_end':
            bridge.sendEvent('tool_call', msg.content);
            break;
          case 'turn_end':
            if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
            setIsProcessing(false);
            bridge.sendEvent('turn_end', msg.content);
            break;
        }
      } catch {}
    });
  }, [onSessionMessage]);

  // Flush pending messages on connect
  useEffect(() => {
    if (connected && pendingMessagesRef.current.length > 0) {
      const queue = [...pendingMessagesRef.current];
      const sentIds = new Set(queue.map(q => q.localId));
      pendingMessagesRef.current = [];
      setMessages(prev => prev.map(msg =>
        sentIds.has(msg.id) ? { ...msg, pending: false } : msg
      ));
      for (const item of queue) rawSendMessage(item.wrappedText);
      setIsProcessing(true);
    }
  }, [connected, rawSendMessage]);

  const handleSend = useCallback((text: string) => {
    const localId = `local_${Date.now()}`;
    let fullText = text;

    // Native: sketch + prompt wrapping
    if (!isWeb && pendingSketch && promptLib) {
      const sketchMsg = promptLib.buildSketchMessage(
        pendingSketch.imageDataUrl, pendingSketch.dimensions, pendingSketch.strokes,
      );
      fullText = sketchMsg + (text ? '\n\n' + text : '');
      setPendingSketch(null);
    }

    // Native: wrap with canvas manifest
    const wrappedText = (!isWeb && promptLib)
      ? promptLib.wrapUserMessage(fullText, storeRef.current?.getManifest() || { components: [], order: [] }, activeTab)
      : fullText;

    const displayText = text || '[Sketch]';

    if (connected || selectedPane) {
      // Web direct mode: DirectConnectionContext shows user message optimistically
      // Native: show it here
      if (!isWeb) {
        setMessages(prev => [...prev, {
          id: localId, timestamp: Date.now(), role: 'user',
          content: { type: 'text', text: displayText },
        }]);
      }
      setIsProcessing(true);
      rawSendMessage(wrappedText);
    } else {
      setMessages(prev => [...prev, {
        id: localId, timestamp: Date.now(), role: 'user',
        content: { type: 'text', text: displayText }, pending: true,
      }]);
      pendingMessagesRef.current.push({ localId, wrappedText });
    }
  }, [connected, selectedPane, rawSendMessage, activeTab, pendingSketch]);

  const handleStop = useCallback(() => {
    if (!connected) return;
    sendInterrupt();
    setIsProcessing(false);
  }, [connected, sendInterrupt]);

  const handleAdopt = useCallback(async (componentId: string) => {
    if (!storeRef.current) return;
    const html = componentHtmlCache.current.get(componentId);
    if (html) await storeRef.current.saveComponent(componentId, html);
  }, []);

  const handleDismiss = useCallback(async (componentId: string) => {
    await storeRef.current?.removeComponent(componentId);
  }, []);

  const handleSketch = useCallback((imageDataUrl: string, width?: number, height?: number, viewportWidth?: number, viewportHeight?: number, strokes?: any[]) => {
    const dimensions = (viewportWidth && viewportHeight && width && height)
      ? { width, height, viewportWidth, viewportHeight } : undefined;
    setPendingSketch({ imageDataUrl, dimensions, strokes });
  }, []);

  const handleImage = useCallback((imageDataUrl: string) => {
    if (!connected) return;
    if (!isWeb && promptLib) {
      const manifest = storeRef.current?.getManifest() || { components: [], order: [] };
      rawSendMessage(promptLib.wrapUserMessage(promptLib.buildImageMessage(imageDataUrl), manifest, activeTab));
    } else {
      rawSendMessage(`[Image attached: ${imageDataUrl.slice(0, 30)}...]`);
    }
  }, [connected, rawSendMessage, activeTab]);

  const handleFile = useCallback((file: { name: string; mime: string; base64: string; size: number }) => {
    if (!connected) return;
    if (!isWeb && promptLib) {
      const manifest = storeRef.current?.getManifest() || { components: [], order: [] };
      rawSendMessage(promptLib.wrapUserMessage(promptLib.buildFileMessage(file), manifest, activeTab));
    } else {
      rawSendMessage(`[File: ${file.name} (${file.mime}, ${file.size} bytes)]\n\nBase64 content:\n${file.base64.slice(0, 200)}...`);
    }
  }, [connected, rawSendMessage, activeTab]);

  const handleOpenSketch = useCallback(() => {
    (bridgeRef.current as any)?.openSketch();
  }, []);

  const handleSelectPane = useCallback((pane: any) => {
    setSelectedPane(pane);
    setTargetTTY(pane.tty);
    ensureSocket();
    setShowGrid(false);
    setMessages([]); // Clear messages for new pane
  }, [setTargetTTY, ensureSocket]);

  const handleBackToGrid = useCallback(() => {
    setShowGrid(true);
    setSelectedPane(null);
    setTargetTTY(null);
  }, [setTargetTTY]);

  if (_tabLoadError && !ChatPanel) {
    return (
      <View style={{ flex: 1, backgroundColor: '#0a0a0a', padding: 20, paddingTop: Constants.statusBarHeight + 20 }}>
        <Text selectable style={{ color: '#ff4444', fontSize: 16, fontWeight: 'bold', marginBottom: 12 }}>Module load error</Text>
        <ScrollView>
          <Text selectable style={{ color: '#aaa', fontSize: 13, fontFamily: 'Menlo' }}>{_tabLoadError}</Text>
        </ScrollView>
      </View>
    );
  }

  // Spatial grid view — pane picker
  if (showGrid && SpatialGrid) {
    return (
      <View style={[styles.container, { backgroundColor: '#0a0a0a', paddingTop: Constants.statusBarHeight }]}>
        <SpatialGrid
          onSelectPane={handleSelectPane}
          selectedTTY={selectedPane?.tty}
        />
        {NotePad && <NotePad />}
      </View>
    );
  }

  // Fallback: SpatialGrid component failed to load — show inline pane list
  if (showGrid && !SpatialGrid) {
    return (
      <View style={[styles.container, { backgroundColor: '#0a0a0a', paddingTop: Constants.statusBarHeight }]}>
        <InlinePaneList onSelectPane={handleSelectPane} />
        {NotePad && <NotePad />}
      </View>
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: '#0a0a0a', paddingTop: Constants.statusBarHeight }]}>
      {/* Back to grid button + pane indicator */}
      {selectedPane && (
        <View style={styles.paneHeader}>
          <TouchableOpacity onPress={handleBackToGrid} style={styles.backBtn}>
            <Text style={styles.backText}>{'< Grid'}</Text>
          </TouchableOpacity>
          <Text style={styles.paneIndicator}>
            {selectedPane.tty.replace('ttys', 's')} - {selectedPane.process}
          </Text>
        </View>
      )}
      {/* Native only: Canvas WebView */}
      {!isWeb && Canvas && (
        <Canvas
          onSendMessage={handleSend}
          onAdopt={handleAdopt}
          onDismiss={handleDismiss}
          onSketch={handleSketch}
          bridgeRef={bridgeRef}
        />
      )}
      {ChatPanel && (
        <View style={isWeb ? styles.webFullScreen : undefined}>
          <ChatPanel
            messages={messages}
            onSend={handleSend}
            onStop={handleStop}
            onSketch={isWeb ? undefined : handleOpenSketch}
            onImage={handleImage}
            onFile={handleFile}
            connected={connected || !!selectedPane}
            connectionState={selectedPane ? 'connected' : connectionState}
            isProcessing={isProcessing}
            pendingSketch={!isWeb && pendingSketch ? { strokeCount: pendingSketch.strokes?.length || 0 } : null}
            onClearSketch={() => setPendingSketch(null)}
            defaultTerminalOpen={isWeb}
          />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  webFullScreen: { flex: 1 },
  paneHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'rgba(255,255,255,0.1)',
  },
  backBtn: {
    paddingRight: 12,
    paddingVertical: 4,
  },
  backText: {
    color: '#4af',
    fontSize: 15,
    fontWeight: '500',
  },
  paneIndicator: {
    color: '#888',
    fontSize: 13,
  },
});
