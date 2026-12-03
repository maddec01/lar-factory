// Whether the window is at least 40rem wide, where the title bar's status group stays open; under it the bar keeps to
// need you, beside its actions.

import { useMediaQuery } from '@/shared/media/useMediaQuery';

export const useWideBar = (): boolean => useMediaQuery('(min-width: 40rem)');
