// Whether a media query matches, kept up as the window changes.

import { useCallback, useSyncExternalStore } from 'react';

export function useMediaQuery(query: string): boolean {
    const subscribe = useCallback(
        (change: () => void) => {
            const list = matchMedia(query);

            list.addEventListener('change', change);

            return () => list.removeEventListener('change', change);
        },
        [query],
    );

    return useSyncExternalStore(subscribe, () => matchMedia(query).matches);
}
