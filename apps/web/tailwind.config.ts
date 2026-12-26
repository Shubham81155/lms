import type { Config } from 'tailwindcss';

const config: Config = {
  darkMode: 'class',
  content: ['./src/pages/**/*.{js,ts,jsx,tsx,mdx}', './src/components/**/*.{js,ts,jsx,tsx,mdx}', './src/app/**/*.{js,ts,jsx,tsx,mdx}'],
  theme: {
    extend: {
      // Shadows take the theme's own tint (indigo) instead of plain black.
      boxShadow: {
        sm: '0 1px 2px 0 rgb(var(--shadow) / calc(0.25 * var(--shadow-strength)))',
        md: '0 4px 10px -2px rgb(var(--shadow) / calc(0.3 * var(--shadow-strength)))',
        lg: '0 10px 24px -6px rgb(var(--shadow) / calc(0.35 * var(--shadow-strength)))',
        xl: '0 18px 36px -10px rgb(var(--shadow) / calc(0.4 * var(--shadow-strength)))',
        '2xl': '0 28px 60px -14px rgb(var(--shadow) / calc(0.55 * var(--shadow-strength)))',
      },
      colors: {
        canvas: 'rgb(var(--canvas) / <alpha-value>)',
        surface: 'rgb(var(--surface) / <alpha-value>)',
        raised: 'rgb(var(--raised) / <alpha-value>)',
        line: 'rgb(var(--line) / <alpha-value>)',
        ink: {
          DEFAULT: 'rgb(var(--ink) / <alpha-value>)',
          muted: 'rgb(var(--ink-muted) / <alpha-value>)',
          subtle: 'rgb(var(--ink-subtle) / <alpha-value>)',
        },
        brand: {
          DEFAULT: 'rgb(var(--brand) / <alpha-value>)',
          hover: 'rgb(var(--brand-hover) / <alpha-value>)',
          fg: 'rgb(var(--brand-fg) / <alpha-value>)',
          mark: 'var(--brand-mark)',
        },
        'on-brand': 'rgb(var(--on-brand) / <alpha-value>)',
        accent: 'rgb(var(--accent) / <alpha-value>)',
        success: 'rgb(var(--success) / <alpha-value>)',
        danger: 'rgb(var(--danger) / <alpha-value>)',
        'on-danger': 'rgb(var(--on-danger) / <alpha-value>)',
        orchid: 'rgb(var(--orchid) / <alpha-value>)',
        primary: {
          50: '#eff6ff',
          100: '#dbeafe',
          500: '#3b82f6',
          600: '#2563eb',
          700: '#1d4ed8',
          800: '#1e40af',
          900: '#1e3a8a',
        },
      },
    },
  },
  plugins: [],
};
export default config;
