// Android soft-input helpers. NativeWindow owns the global refcounted arm;
// these types/helpers only keep the three custom editing surfaces aligned on
// one narrow duck type.

export const IS_ANDROID = typeof process !== "undefined" && process.platform === "android";

export type TextInputWindow = {
  startTextInput?: () => void;
  stopTextInput?: () => void;
  requestTextInput?: () => void;
};

export function textInputWindow(): TextInputWindow | undefined {
  return (globalThis as { __nativeWindow?: TextInputWindow }).__nativeWindow;
}
