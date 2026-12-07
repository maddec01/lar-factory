import { isRecord, REASONING_EFFORT_OPTION_IDS } from '@lar-factory/shared';

/** Option descriptors inline on `capabilities` or referenced via `optionProfileId` in `modelCapabilityProfiles`. */
export function optionDescriptors(capabilities: unknown, profiles?: unknown): Record<string, unknown>[] {
    if (!isRecord(capabilities)) return [];

    const inline = Array.isArray(capabilities.optionDescriptors) ? capabilities.optionDescriptors : undefined;
    const profileId = typeof capabilities.optionProfileId === 'string' ? capabilities.optionProfileId : undefined;
    const resolved =
        inline ??
        (profileId && isRecord(profiles) && Object.hasOwn(profiles, profileId) && Array.isArray(profiles[profileId])
            ? profiles[profileId]
            : []);

    return resolved.filter(isRecord);
}

/** T3 primary reasoning/effort select descriptor only; option IDs and labels are the entire public surface. */
export function modelEfforts(capabilities: unknown, profiles?: unknown): { value: string; label: string }[] {
    const selectDescriptors = optionDescriptors(capabilities, profiles).filter((entry) => entry.type === 'select');
    const effort = REASONING_EFFORT_OPTION_IDS.map((id) => selectDescriptors.find((entry) => entry.id === id)).find(
        Boolean,
    );
    const options = Array.isArray(effort?.options) ? effort.options.filter(isRecord) : [];

    return options.flatMap((option) =>
        typeof option.id === 'string' && typeof option.label === 'string'
            ? [{ value: option.id, label: option.label }]
            : [],
    );
}

/** A manifest model may inherit descriptors from its named profile, or replace them explicitly. */
export function manifestEfforts(provider: unknown, model: unknown) {
    if (!isRecord(provider) || !isRecord(model)) return [];

    const profile =
        isRecord(provider.profiles) && typeof model.profile === 'string' ? provider.profiles[model.profile] : undefined;

    return modelEfforts(model.capabilities ?? (isRecord(profile) ? profile.capabilities : undefined));
}
