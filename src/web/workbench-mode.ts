import { createContext, useContext, useLayoutEffect } from 'react';

export const FocusedGameContext = createContext<(active: boolean) => void>(() => {});

export function useFocusedGame(active: boolean) {
  const setFocusedGame = useContext(FocusedGameContext);
  useLayoutEffect(() => {
    if (!active) return;
    setFocusedGame(true);
    return () => setFocusedGame(false);
  }, [active, setFocusedGame]);
}
