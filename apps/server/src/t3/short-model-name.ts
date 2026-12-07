// T3's short model names, synced with pingdotgg/t3code main at 7b89e29a6da8ce2dcb1ee1bb975f8ab0a440bbb6:
// modelShortName in packages/provider-core/src/modelShortName.ts and modelFamilies in
// packages/client-runtime/src/providerClients.ts (plus provider-*/src/client.ts).

/** The name prefixes each driver's own models carry (modelFamilies). */
const DRIVER_FAMILIES: Record<string, readonly string[]> = {
    codex: ['GPT-', 'GPT '],
    claudeAgent: ['Claude '],
    antigravity: ['Gemini '],
    cursor: ['Grok '],
    muse: ['Muse '],
};

const FAMILIES = ['Claude ', 'GPT-', 'GPT ', 'Gemini ', 'Muse ', 'Grok '];

/** Words that don't tell models apart once the family is gone. */
const GENERIC_WORDS = new Set(
    (
        'pro flash mini max lite nano ultra plus fast turbo preview latest thinking reasoning build code image vision ' +
        'audio live custom tools exp experimental chat tts stt non transcribe'
    ).split(' '),
);

const VERSION = /^v?\d+(?:\.\d+)*[a-z]?$/i;
/** A vendor's name before a colon, such as "Anthropic: Claude Opus 5.5". */
const VENDOR_PREFIX = /^[A-Z][\w.&\- ]{0,24}: (?=\S)/;

/** T3's short name for a model named `name` on `driver`'s instances; `name` itself when T3 shortens nothing. */
export function shortModelName(name: string, driver: string): string {
    const own = Object.hasOwn(DRIVER_FAMILIES, driver) ? DRIVER_FAMILIES[driver]! : [];
    const bare = name.replace(VENDOR_PREFIX, '');

    return withoutFamily(bare, own) ?? (hasTellingWord(bare) ? bare : name);
}

function withoutFamily(name: string, own: readonly string[]): string | undefined {
    const family = FAMILIES.find((prefix) => name.startsWith(prefix));

    if (!family) return undefined;

    const rest = name.slice(family.length).trim();

    // On its own provider any word besides a version is enough; elsewhere a generic one leaves the name unclear.
    if (!(own.includes(family) ? words(rest).length > 0 : hasTellingWord(rest))) return undefined;

    return /\s/.test(rest) ? rest : rest.replaceAll('-', ' ');
}

const words = (name: string): string[] =>
    name
        .replace(/\(.*?\)/g, ' ')
        .split(/[\s-]+/)
        .filter((word) => word.length > 0 && !VERSION.test(word));

const hasTellingWord = (name: string): boolean => words(name).some((word) => !GENERIC_WORDS.has(word.toLowerCase()));
