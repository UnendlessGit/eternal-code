declare const __ETERNAL_VERSION__: string | undefined;

/** Set at build time from package.json. */
export const VERSION: string = typeof __ETERNAL_VERSION__ === "string" ? __ETERNAL_VERSION__ : "0.0.0-dev";
