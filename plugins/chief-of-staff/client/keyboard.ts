import { useEffect, useState, type RefObject } from "react";
import { Keyboard, LayoutAnimation, Platform, type KeyboardEvent, type View } from "react-native";

export function useKeyboardOverlap(target: RefObject<View | null>): number {
  const [overlap, setOverlap] = useState(0);

  useEffect(() => {
    if (Platform.OS === "web") return;
    const ios = Platform.OS === "ios";

    function animate(event: KeyboardEvent): void {
      if (!ios || !(event.duration > 0)) return;
      LayoutAnimation.configureNext({
        duration: event.duration,
        update: { duration: event.duration, type: LayoutAnimation.Types.keyboard },
      });
    }

    function onChange(event: KeyboardEvent): void {
      const view = target.current;
      if (view === null) return;
      view.measureInWindow((_x, y, _width, height) => {
        const next = Math.max(0, Math.round(y + height - event.endCoordinates.screenY));
        animate(event);
        setOverlap(next);
      });
    }

    function onHide(event: KeyboardEvent): void {
      animate(event);
      setOverlap(0);
    }

    const subscriptions = ios
      ? [Keyboard.addListener("keyboardWillChangeFrame", onChange), Keyboard.addListener("keyboardWillHide", onHide)]
      : [Keyboard.addListener("keyboardDidShow", onChange), Keyboard.addListener("keyboardDidHide", onHide)];
    return () => {
      for (const subscription of subscriptions) subscription.remove();
    };
  }, [target]);

  return overlap;
}
