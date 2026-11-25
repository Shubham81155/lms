// Shared by the server layout and the client ThemeProvider, so it lives outside the 'use client' module.

export const THEME_STORAGE_KEY = 'lms_theme';

/**
 * Runs in <head> before the first paint (see app/layout.tsx): a saved choice wins, else the device's light/dark
 * setting. Without it the page would paint dark and then switch, a visible flash for light-mode users.
 */
export const THEME_BOOT_SCRIPT = `(function(){try{var s=localStorage.getItem('${THEME_STORAGE_KEY}');var d=s?s==='dark':!window.matchMedia||window.matchMedia('(prefers-color-scheme: dark)').matches;document.documentElement.classList.toggle('dark',d);document.documentElement.style.colorScheme=d?'dark':'light';}catch(e){}})();`;
