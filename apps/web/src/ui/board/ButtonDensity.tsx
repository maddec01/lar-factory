// A surface's button density for the controls it holds that the board also shows elsewhere: Open thread, a pull
// request's link, Start and its split half, Move to List and Abandon sit on a row or a card at `sm` and in a dialog's
// footer at `md`. The surface says which (ButtonDensityProvider, such as DialogActions); the controls ask for their
// kind's props with useButtonKind, which takes the surface's size unless the call names one.

import type { ReactNode } from 'react';

import { DensityContext, OutlineContext, TintContext } from './ButtonDensityContext';
import type { ButtonDensity } from './ButtonKinds';

/** Sets the density of the button kinds inside it: `md` in a dialog's footer or a form, `sm` (the default) elsewhere. */
export function ButtonDensityProvider({
    density,
    children,
}: {
    /** The surface's density. */
    density: ButtonDensity;
    /** The surface's controls. */
    children: ReactNode;
}) {
    return <DensityContext.Provider value={density}>{children}</DensityContext.Provider>;
}

/** The board's action surfaces: a row's or a map card's actions, which show on hover, and the title bar's Add item. Every
 *  button inside that asks for its kind with useButtonKind takes the brand tint (the `tinted` recipe), whatever its kind,
 *  so these actions read the same everywhere; App controls stay quiet and destructive ones keep their danger recipe.
 *  `tinted={false}` sets it aside, as a yellow card (work that waits on you) does: its actions keep their outline. */
export function TintedActions({ children, tinted = true }: { children: ReactNode; tinted?: boolean }) {
    return <TintContext.Provider value={tinted}>{children}</TintContext.Provider>;
}

/** Actions beside another one that is their area's Main, such as a dialog footer's while a brief waits for approval:
 *  each button inside that asks for its kind with useButtonKind keeps its outline; danger tones keep their recipe. */
export function OutlinedActions({ children, outlined }: { children: ReactNode; outlined: boolean }) {
    return <OutlineContext.Provider value={outlined}>{children}</OutlineContext.Provider>;
}
