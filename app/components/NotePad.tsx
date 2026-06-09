/**
 * NotePad — persistent text clipboard on the home screen.
 * Auto-saves to AsyncStorage on every change.
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  View, Text, TextInput, StyleSheet, Platform,
} from 'react-native';

const STORAGE_KEY = 'morph_notepad_text';
const SAVE_DELAY = 500; // debounce ms

// Lazy-load AsyncStorage so a missing native module doesn't break the component.
let AsyncStorage: any = null;
try {
  AsyncStorage = require('@react-native-async-storage/async-storage').default;
} catch {
  AsyncStorage = null;
}

export default function NotePad() {
  const [text, setText] = useState('');
  const [loaded, setLoaded] = useState(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Load saved text on mount
  useEffect(() => {
    if (!AsyncStorage) { setLoaded(true); return; }
    AsyncStorage.getItem(STORAGE_KEY).then((saved: string | null) => {
      if (saved) setText(saved);
      setLoaded(true);
    }).catch(() => setLoaded(true));
  }, []);

  // Debounced save
  const handleChange = useCallback((val: string) => {
    setText(val);
    if (!AsyncStorage) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      AsyncStorage.setItem(STORAGE_KEY, val).catch(() => {});
    }, SAVE_DELAY);
  }, []);

  if (!loaded) return null;

  return (
    <View style={styles.container}>
      <Text style={styles.label}>Notes</Text>
      <TextInput
        style={styles.input}
        value={text}
        onChangeText={handleChange}
        placeholder="Write notes here..."
        placeholderTextColor="#555"
        multiline
        textAlignVertical="top"
        autoCorrect={false}
        spellCheck={false}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginHorizontal: 16,
    marginTop: 16,
    flex: 1,
  },
  label: {
    color: '#888',
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 6,
  },
  input: {
    flex: 1,
    backgroundColor: '#111',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.1)',
    color: '#fff',
    fontSize: 14,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    padding: 12,
    lineHeight: 20,
  },
});
