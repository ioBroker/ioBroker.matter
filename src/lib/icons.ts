const ICD_LIT_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">' +
    '<path d="M11.4 2.9C8.9 3.7 7.2 6 7.2 8.8c0 3.7 3 6.7 6.7 6.7 1.7 0 3.3-.6 4.5-1.7-2.4.2-4.6-1-5.9-3s-1.5-4.9-.6-7.5c-.2-.2-.3-.3-.5-.4" ' +
    'stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<text x="12" y="22" text-anchor="middle" font-family="Roboto, Arial, sans-serif" font-size="6" font-weight="800" ' +
    'letter-spacing=".15" fill="currentColor">LIT</text></svg>';

/**
 * Moon-with-"LIT" glyph for the Battery Saver Mode indicator. `currentColor` is intentional: the Device
 * Manager inlines `data:image/svg` icons into the DOM, so the indicator colour tints this one asset.
 */
export const ICD_LIT_ICON = `data:image/svg+xml;base64,${Buffer.from(ICD_LIT_SVG, 'utf8').toString('base64')}`;

/** Material Design "video" glyph, for the camera live view action. */
const CAMERA_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    '<path fill="currentColor" d="M17,10.5V7A1,1 0 0,0 16,6H4A1,1 0 0,0 3,7V17A1,1 0 0,0 4,18H16A1,1 0 0,0 17,17V13.5L21,17.5V6.5L17,10.5Z"/></svg>';

export const CAMERA_ICON = `data:image/svg+xml;base64,${Buffer.from(CAMERA_SVG, 'utf8').toString('base64')}`;

/** A Material Design glyph as a `data:` icon; `currentColor` lets the Device Manager tint it, see {@link ICD_LIT_ICON}. */
function mdiIcon(path: string): string {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="${path}"/></svg>`;
    return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

/** Pan-tilt-zoom buttons of a camera: GUIs without a camera view show them as ordinary buttons. */
export const PAN_LEFT_ICON = mdiIcon('M15.41,16.58L10.83,12L15.41,7.41L14,6L8,12L14,18L15.41,16.58Z');
export const PAN_RIGHT_ICON = mdiIcon('M8.59,16.58L13.17,12L8.59,7.41L10,6L16,12L10,18L8.59,16.58Z');
export const TILT_UP_ICON = mdiIcon('M7.41,15.41L12,10.83L16.59,15.41L18,14L12,8L6,14L7.41,15.41Z');
export const TILT_DOWN_ICON = mdiIcon('M7.41,8.58L12,13.17L16.59,8.58L18,10L12,16L6,10L7.41,8.58Z');
export const ZOOM_IN_ICON = mdiIcon(
    'M15.5,14L20.5,19L19,20.5L14,15.5V14.71L13.73,14.43C12.59,15.41 11.11,16 9.5,16A6.5,6.5 0 0,1 3,9.5A6.5,6.5 0 0,1 9.5,3A6.5,6.5 0 0,1 16,9.5C16,11.11 15.41,12.59 14.43,13.73L14.71,14H15.5M9.5,14C12,14 14,12 14,9.5C14,7 12,5 9.5,5C7,5 5,7 5,9.5C5,12 7,14 9.5,14M12,10H10V12H9V10H7V9H9V7H10V9H12V10Z',
);
export const ZOOM_OUT_ICON = mdiIcon(
    'M15.5,14H14.71L14.43,13.73C15.41,12.59 16,11.11 16,9.5A6.5,6.5 0 0,0 9.5,3A6.5,6.5 0 0,0 3,9.5A6.5,6.5 0 0,0 9.5,16C11.11,16 12.59,15.41 13.73,14.43L14,14.71V15.5L19,20.5L20.5,19L15.5,14M9.5,14C7,14 5,12 5,9.5C5,7 7,5 9.5,5C12,5 14,7 14,9.5C14,12 12,14 9.5,14M7,9H12V10H7V9Z',
);

/** Volume and mute of a speaker: GUIs without a player view show them as ordinary controls. */
export const VOLUME_ICON = mdiIcon(
    'M14,3.23V5.29C16.89,6.15 19,8.83 19,12C19,15.17 16.89,17.84 14,18.7V20.77C18,19.86 21,16.28 21,12C21,7.72 18,4.14 14,3.23M16.5,12C16.5,10.23 15.5,8.71 14,7.97V16C15.5,15.29 16.5,13.76 16.5,12M3,9V15H7L12,20V4L7,9H3Z',
);
export const VOLUME_OFF_ICON = mdiIcon(
    'M12,4L9.91,6.09L12,8.18M4.27,3L3,4.27L7.73,9H3V15H7L12,20V13.27L16.25,17.53C15.58,18.04 14.83,18.46 14,18.7V20.77C15.38,20.45 16.63,19.82 17.68,18.96L19.73,21L21,19.73L12,10.73M19,12C19,12.94 18.8,13.82 18.46,14.64L19.97,16.15C20.62,14.91 21,13.5 21,12C21,7.72 18,4.14 14,3.23V5.29C16.89,6.15 19,8.83 19,12M16.5,12C16.5,10.23 15.5,8.71 14,7.97V10.18L16.45,12.63C16.5,12.43 16.5,12.21 16.5,12Z',
);
