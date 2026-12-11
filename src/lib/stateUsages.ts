/**
 * Where the bridges and devices of this instance use states and objects: the answer to the message `getStateUsages`
 * that admin sends to every instance with `common.supportedMessages.stateUsages`
 * (`StateUsagesRequest` / `StateUsagesAnswer` of js-controller 8, defined here as `@iobroker/types` does not have them
 * yet). admin shows it in the object browser and warns with it before an object is deleted or renamed.
 *
 * - The configured object of a bridged device or a device (a device, channel or state) is read and controlled.
 * - The states the running device took from it by the type detection: the subscribed ones are read and their changes
 *   are reported to Matter (`trigger`), those of a writable property are written. Seen only while it runs.
 *
 * The nodes paired by the controller only use states of this instance, so they are not reported.
 */
import type { DeviceStateIds } from './devices/GenericDevice';
import { LANGUAGES } from './i18nUtils';

/** `read`: the value is read, `write`: it is written, `trigger`: its change is reported to Matter */
export type StateUsageAccess = 'read' | 'write' | 'trigger';

/** One usage as admin expects it (`StateUsage` of js-controller 8) */
export interface StateUsage {
    /** ID of the state or object */
    id: string;
    /** `id` is a pattern; the bridges and devices name only exact IDs */
    pattern?: boolean;
    access?: StateUsageAccess[];
    /** The place in the language of the request: the bridge and its device, or the device */
    where: string[];
    /** The bridge or device object `matter.<instance>.bridges.<uuid>` or `matter.<instance>.devices.<uuid>` */
    objectId?: string;
    /** The admin tab of this instance */
    link?: string;
    /** `false` if the bridge, the device or the entry of the bridge is disabled */
    active?: boolean;
    /** The state was taken from the configured object by the running device, it is not configured itself */
    runtime?: boolean;
}

/** The message of admin (`StateUsagesRequest` of js-controller 8) */
export interface StateUsagesRequest {
    /** Only the usages of these IDs; all without it */
    ids?: string[];
    /** The language of `where` */
    lang?: ioBroker.Languages;
}

/** The answer (`StateUsagesAnswer` of js-controller 8) */
export interface StateUsagesAnswer {
    version: 1;
    usages: StateUsage[];
    error?: string;
}

const ACCESS: StateUsageAccess[] = ['read', 'write', 'trigger'];

/**
 * Takes the IDs and the language from the message of admin and drops everything else
 *
 * @param message the message `getStateUsages`
 */
export function readStateUsagesRequest(message: unknown): StateUsagesRequest {
    const request: StateUsagesRequest = {};
    if (!message || typeof message !== 'object') {
        return request;
    }
    if ('ids' in message && Array.isArray(message.ids)) {
        request.ids = message.ids.filter((id): id is string => typeof id === 'string' && !!id);
    }
    const lang = 'lang' in message ? LANGUAGES.find(language => language === message.lang) : undefined;
    if (lang) {
        request.lang = lang;
    }
    return request;
}

/** The fields of a bridge entry or a device that say which object it uses */
interface ConfiguredObject {
    oid: string;
    uuid?: string;
    name?: string;
    enabled?: unknown;
}

/**
 * Reads the fields of a stored bridge entry or device; undefined if it names no object
 *
 * @param config an entry of `native.list` of a bridge, or the `native` of a device
 */
function configuredObject(config: unknown): ConfiguredObject | undefined {
    if (!config || typeof config !== 'object' || !('oid' in config) || typeof config.oid !== 'string' || !config.oid) {
        return undefined;
    }
    return {
        oid: config.oid,
        uuid: 'uuid' in config && typeof config.uuid === 'string' ? config.uuid : undefined,
        name: 'name' in config && typeof config.name === 'string' ? config.name : undefined,
        enabled: 'enabled' in config ? config.enabled : undefined,
    };
}

/** What `collectStateUsages` needs */
export interface CollectOptions {
    /** The objects `<namespace>.bridges.<uuid>` and `<namespace>.devices.<uuid>` as they are stored, the disabled too */
    objects: Iterable<ioBroker.ChannelObject>;
    /**
     * The states the running device took from its configured object, undefined if it does not run
     *
     * @param objectId the bridge or device object
     * @param uuid the entry of the bridge, undefined for a device
     */
    stateIdsOf: (objectId: string, uuid?: string) => DeviceStateIds | undefined;
    /** Only the usages of these IDs; all if not set or empty */
    ids?: string[];
    lang: ioBroker.Languages;
    /** `getText` of the adapter: the texts of `src/lib/i18n` in all languages */
    getText: (key: string, ...args: string[]) => ioBroker.Translated;
    /** The admin tab of the instance, `tab-matter-<instance>` */
    tab: string;
}

/**
 * A text in the language with `%s` replaced by `value`; the function as replacement keeps a `$&` in it as it is
 *
 * @param texts the text in all languages, from `getText(key, '%s')`
 * @param lang the language
 * @param value the value for `%s`
 */
function fill(texts: ioBroker.Translated, lang: ioBroker.Languages, value: string): string {
    return (texts[lang] || texts.en).replace('%s', () => value);
}

/**
 * The name of the bridge or device in the language, from its object or else its configuration
 *
 * @param obj the bridge or device object
 * @param lang the language
 */
function nameOf(obj: ioBroker.ChannelObject, lang: ioBroker.Languages): string {
    const name = obj.common?.name;
    if (name && typeof name === 'object') {
        return name[lang] || name.en || obj.native.name || obj.native.uuid;
    }
    return name || obj.native.name || obj.native.uuid;
}

/**
 * Collects the usages of the bridges and devices: one per entry of a bridge or device and ID.
 *
 * @param options the configuration, the running devices and the request
 */
export function collectStateUsages(options: CollectOptions): StateUsage[] {
    const { stateIdsOf, lang, getText } = options;
    const wanted = options.ids?.length ? new Set(options.ids) : null;
    const link = `#${options.tab}`;
    const result: StateUsage[] = [];

    /** One place: the configured object, and the states the running device took from it */
    const addPlace = (
        objectId: string,
        where: string[],
        oid: string,
        active: boolean,
        stateIds: DeviceStateIds | undefined,
    ): void => {
        const ids = new Map<string, { access: Set<StateUsageAccess>; runtime: boolean }>();
        const add = (id: string, access: StateUsageAccess[], runtime: boolean): void => {
            if (wanted && !wanted.has(id)) {
                return;
            }
            const entry = ids.get(id);
            if (entry) {
                access.forEach(one => entry.access.add(one));
                entry.runtime &&= runtime;
            } else {
                ids.set(id, { access: new Set(access), runtime });
            }
        };
        add(oid, ['read', 'write'], false);
        stateIds?.subscribed.forEach(id => add(id, ['read', 'trigger'], true));
        stateIds?.read.forEach(id => add(id, ['read'], true));
        stateIds?.write.forEach(id => add(id, ['write'], true));

        for (const [id, { access, runtime }] of ids) {
            const usage: StateUsage = {
                id,
                access: ACCESS.filter(one => access.has(one)),
                where,
                objectId,
                link,
            };
            if (!active) {
                usage.active = false;
            }
            if (runtime) {
                usage.runtime = true;
            }
            result.push(usage);
        }
    };

    for (const obj of options.objects) {
        if (!obj?._id || !obj.native || obj.native.deleted) {
            continue;
        }
        // matter.0.bridges.<uuid> or matter.0.devices.<uuid>
        const kind = obj._id.split('.')[2];
        if (kind === 'bridges') {
            const bridgeWhere = fill(getText('Bridge "%s"', '%s'), lang, nameOf(obj, lang));
            const list: unknown = obj.native.list;
            for (const entry of Array.isArray(list) ? list.map(configuredObject) : []) {
                if (!entry) {
                    continue;
                }
                // like syncDevices(): a bridge runs unless it is disabled, an entry only if it is enabled
                addPlace(
                    obj._id,
                    [bridgeWhere, entry.name || entry.oid],
                    entry.oid,
                    obj.native.enabled !== false && !!entry.enabled,
                    entry.uuid ? stateIdsOf(obj._id, entry.uuid) : undefined,
                );
            }
        } else if (kind === 'devices') {
            const device = configuredObject(obj.native);
            if (!device) {
                continue;
            }
            addPlace(
                obj._id,
                [fill(getText('Device "%s"', '%s'), lang, nameOf(obj, lang))],
                device.oid,
                device.enabled !== false,
                stateIdsOf(obj._id),
            );
        }
    }
    return result;
}
