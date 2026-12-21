/**
 * PROJECT DREXDEL - RESPONSIVE & KEYBOARD-AWARE SCREEN WRAPPER
 *
 * Keyboard-handling is global now: `app/_layout.tsx` wraps the whole
 * navigator in one `KeyboardAvoidingView` (`ios: 'padding'`) and Android uses
 * native `softwareKeyboardLayoutMode: 'resize'`, so EVERY screen is pushed up
 * above the soft keyboard — nothing is buried by the board.
 *
 * This component is the per-screen companion: it wraps content in a
 * `TouchableWithoutFeedback` so tapping the backdrop dismisses the keyboard,
 * and it exports the responsive/scaling helpers used by the chat screens.
 */

import React from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  TouchableWithoutFeedback,
  Keyboard,
  useWindowDimensions,
  StyleProp,
  ViewStyle,
  ViewProps,
} from 'react-native';

type KeyboardAwareViewProps = ViewProps & { style?: StyleProp<ViewStyle> };

export const KeyboardAwareView = React.forwardRef<
  KeyboardAvoidingView,
  KeyboardAwareViewProps
>((props, ref) => {
    const { children, style, ...rest } = props;
    return (
      <TouchableWithoutFeedback onPress={Keyboard.dismiss} accessible={false}>
        <KeyboardAvoidingView
          ref={ref}
          {...rest}
          style={[styles.fill, style]}
          behavior={undefined}
          keyboardVerticalOffset={0}
        >
          {children}
        </KeyboardAvoidingView>
      </TouchableWithoutFeedback>
    );
  }
);

KeyboardAwareView.displayName = 'KeyboardAwareView';

const styles = StyleSheet.create({
  fill: { flex: 1 },
});

/**
 * Responsive scale factor based on the current window width, anchored to an
 * iPhone 14 width (390 pt) and clamped so tablets/small phones don't explode.
 * Use it to scale font sizes / padding so the layout adapts to screen size.
 */
export function useScale(): number {
  const { width } = useWindowDimensions();
  const scale = width / 390;
  return Math.min(1.4, Math.max(0.82, scale));
}

/** Height a chat composer bar roughly occupies (input + its vertical padding). */
export function useComposerHeight(): number {
  const scale = useScale();
  return Math.round((40 + 20) * scale); // inputField minHeight(40) + inputBar padding(10*2)
}

/**
 * Conservative bottom clearance so a pinned composer never sits under the
 * iPhone X home-bar / Android nav-bar when the keyboard is closed.
 */
export function useBottomInset(): number {
  return Platform.OS === 'ios' ? 28 : 0;
}
