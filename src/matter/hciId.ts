/** The HCI device number a `hciId` setting names: an integer from 0 to 255, undefined for an empty or other value. */
export function parseHciId(value: string | undefined): number | undefined {
    if (value === undefined || value.trim() === '') {
        return undefined;
    }
    const id = parseInt(value, 10);
    return Number.isInteger(id) && id >= 0 && id <= 255 ? id : undefined;
}
