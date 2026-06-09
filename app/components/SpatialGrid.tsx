/**
 * SpatialGrid — visual pane picker mirroring Ghostty terminal layout.
 *
 * Fetches /v2/claude/layout and renders proportionally-sized colored
 * rectangles for each pane. Tap a pane to select it as the target for
 * message routing (by TTY).
 */

import React, { useEffect, useState, useCallback } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, ActivityIndicator,
  Dimensions, Platform,
} from 'react-native';
import { getSetting } from '../lib/settings';

// ─── Types ───

interface Pane {
  tty: string;
  process: string;
  rows: number;
  cols: number;
  x: number;  // 0..1 fractional position
  y: number;
  w: number;  // 0..1 fractional size
  h: number;
  focused?: boolean;
  idle?: boolean;
  routable?: boolean;
  sessionId?: string | null;
  display?: string | null;
  cwd?: string | null;
  textPreview?: string | null;
}

interface LayoutWindow {
  id: number;
  bounds: { x: number; y: number; w: number; h: number };
  panes: Pane[];
}

interface LayoutResponse {
  windows: LayoutWindow[];
  ts: number;
}

interface Props {
  onSelectPane: (pane: Pane) => void;
  selectedTTY?: string | null;
}

// ─── Colors ───

const PANE_COLORS = [
  '#1a3a5c', // deep blue
  '#3c1a5c', // purple
  '#1a5c3a', // green
  '#5c3a1a', // orange-brown
  '#5c1a3a', // magenta
  '#1a5c5c', // teal
  '#5c5c1a', // olive
  '#3a1a5c', // violet
  '#1a3c5c', // steel blue
];

function paneColor(index: number, focused?: boolean): string {
  const base = PANE_COLORS[index % PANE_COLORS.length];
  if (focused) return '#2a5a8a';
  return base;
}

// ─── Component ───

export default function SpatialGrid({ onSelectPane, selectedTTY }: Props) {
  const [layout, setLayout] = useState<LayoutResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchLayout = useCallback(async () => {
    try {
      const url = getSetting('serverUrl') || 'http://localhost:3001';
      const base = url.includes('example-host') ? 'http://localhost:3001' : url;
      const token = 'test-token';

      const res = await fetch(`${base}/v2/claude/layout`, {
        headers: { 'Authorization': `Bearer ${token}` },
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: LayoutResponse = await res.json();
      setLayout(data);
      setError(null);
    } catch (e: any) {
      setError(e?.message || 'Failed to fetch layout');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchLayout();
    // Refresh every 5s
    const interval = setInterval(fetchLayout, 5000);
    return () => clearInterval(interval);
  }, [fetchLayout]);

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color="#888" />
      </View>
    );
  }

  if (error || !layout || layout.windows.length === 0) {
    return (
      <View style={styles.center}>
        <Text style={styles.errorText}>{error || 'No windows detected'}</Text>
        <TouchableOpacity onPress={fetchLayout} style={styles.retryBtn}>
          <Text style={styles.retryText}>Retry</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const win = layout.windows[0];
  const panes = win.panes;

  // Calculate grid dimensions — use available screen width
  const screenWidth = Dimensions.get('window').width - 32; // 16px padding each side
  const aspectRatio = win.bounds.h / win.bounds.w;
  const gridHeight = Math.min(screenWidth * aspectRatio, 400);

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>Terminal Panes</Text>
        <Text style={styles.subtitle}>{panes.length} panes</Text>
      </View>

      <View style={[styles.grid, { width: screenWidth, height: gridHeight }]}>
        {panes.map((pane, i) => {
          const isSelected = selectedTTY === pane.tty;
          const left = pane.x * screenWidth;
          const top = pane.y * gridHeight;
          const width = pane.w * screenWidth;
          const height = pane.h * gridHeight;

          // Short label
          const proc = pane.process || '?';
          const ttyShort = pane.tty.replace('ttys', 's');
          const label = pane.display || (proc === 'claude' ? 'Claude' : proc);
          const cwdShort = pane.cwd
            ? pane.cwd.split('/').pop() || ''
            : '';

          const canRoute = pane.routable !== false;

          return (
            <TouchableOpacity
              key={pane.tty}
              style={[
                styles.pane,
                {
                  left, top, width, height,
                  backgroundColor: paneColor(i, pane.focused),
                  borderColor: isSelected ? '#4af' : 'rgba(255,255,255,0.15)',
                  borderWidth: isSelected ? 2 : 1,
                  opacity: canRoute ? 1 : 0.35,
                },
              ]}
              activeOpacity={0.7}
              disabled={!canRoute}
              onPress={() => onSelectPane(pane)}
            >
              <Text style={styles.paneLabel} numberOfLines={1}>{label}</Text>
              {cwdShort ? (
                <Text style={styles.paneCwd} numberOfLines={1}>{cwdShort}</Text>
              ) : null}
              <Text style={styles.paneTTY}>{ttyShort}</Text>
              {pane.focused && <View style={styles.focusDot} />}
              {pane.idle && (
                <Text style={styles.idleBadge}>idle</Text>
              )}
            </TouchableOpacity>
          );
        })}
      </View>
    </View>
  );
}

// ─── Styles ───

const styles = StyleSheet.create({
  container: {
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 12,
  },
  center: {
    padding: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  errorText: {
    color: '#ff4444',
    fontSize: 14,
    marginBottom: 12,
  },
  retryBtn: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 6,
    backgroundColor: '#222',
  },
  retryText: {
    color: '#aaa',
    fontSize: 14,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  title: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },
  subtitle: {
    color: '#888',
    fontSize: 13,
  },
  grid: {
    position: 'relative',
    backgroundColor: '#111',
    borderRadius: 8,
    overflow: 'hidden',
  },
  pane: {
    position: 'absolute',
    borderRadius: 4,
    padding: 6,
    justifyContent: 'space-between',
    overflow: 'hidden',
  },
  paneLabel: {
    color: '#fff',
    fontSize: 12,
    fontWeight: '600',
  },
  paneCwd: {
    color: 'rgba(255,255,255,0.5)',
    fontSize: 10,
  },
  paneTTY: {
    color: 'rgba(255,255,255,0.35)',
    fontSize: 9,
    alignSelf: 'flex-end',
  },
  focusDot: {
    position: 'absolute',
    top: 4,
    right: 4,
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: '#4f4',
  },
  idleBadge: {
    position: 'absolute',
    bottom: 4,
    left: 6,
    color: 'rgba(255,255,255,0.3)',
    fontSize: 9,
  },
});
