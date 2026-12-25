// Utility classes speak in roles ("surface", "error"). What a role looks like
// is decided once, by the CSS variables at the top of style.css.
const color = (name) => `rgb(var(--c-${name}) / <alpha-value>)`;
const roles = (...names) => Object.fromEntries(names.map(n => [n, color(n)]));

module.exports = {
    theme: {
        extend: {
            colors: {
                ...roles('background', 'surface', 'surface-container-lowest', 'surface-container-low', 'surface-container', 'surface-container-high',
                    'on-background', 'on-surface', 'on-surface-variant', 'primary', 'on-primary', 'primary-container', 'on-primary-container',
                    'secondary', 'on-secondary', 'secondary-container', 'on-secondary-container', 'error', 'on-error', 'error-container',
                    'tertiary', 'success', 'inverse-surface', 'inverse-on-surface', 'outline', 'outline-variant'),
            },
            // The brand colours are too light to read as text, so text uses their dark shades.
            textColor: Object.fromEntries(['primary', 'secondary', 'tertiary', 'success', 'error', 'money'].map(n => [n, color(`${n}-text`)])),
            fontSize: {
                xs: ['14px', '1.4'], sm: ['16px', '1.5'], base: ['18px', '1.5'], lg: ['20px', '1.35'],
                xl: ['24px', '1.3'], '2xl': ['28px', '1.25'], '3xl': ['32px', '1.2'],
            },
            borderRadius: { DEFAULT: '8px', lg: '16px', xl: '16px', '2xl': '24px', full: '9999px' },
            boxShadow: { sm: 'var(--shadow-sm)', DEFAULT: 'var(--shadow-sm)', md: 'var(--shadow-md)', lg: 'var(--shadow-lg)', xl: 'var(--shadow-lg)' },
            spacing: { xs: '4px', sm: '8px', md: '16px', lg: '24px', xl: '32px' },
            fontFamily: { sans: ['var(--font-body)'], display: ['var(--font-display)'], mono: ['var(--font-mono)'] },
        },
    },
};
