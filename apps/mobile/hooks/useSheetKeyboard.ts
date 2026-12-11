/**
 * useSheetKeyboard — keyboard-aware bottom padding for bottom sheets with inputs.
 *
 * When keyboard is hidden → full safe area padding (home indicator).
 * When keyboard is visible → minimal padding (keyboard provides the spacing).
 */

import { useState, useEffect } from 'react';
import { Keyboard, Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

/**
 * Returns bottom padding that collapses when keyboard is shown.
 * Use inside a sheet, where the safe-area insets match its detent.
 */
export function useSheetBottomPadding(extra = 16): number {
  const insets = useSafeAreaInsets();
  const [keyboardVisible, setKeyboardVisible] = useState(() => Keyboard.isVisible());

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';

    const showSub = Keyboard.addListener(showEvent, () => setKeyboardVisible(true));
    const hideSub = Keyboard.addListener(hideEvent, () => setKeyboardVisible(false));

    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  if (keyboardVisible) {
    return extra; // Minimal padding — keyboard provides the rest
  }

  return insets.bottom + extra;
}
