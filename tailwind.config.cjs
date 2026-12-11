/* Tailwind, compiled at build time into app.css (npm run build) rather
   than by the Play CDN in the browser, which rebuilt the stylesheet on
   every page load and watched the DOM to rebuild it on every render —
   about 0.4 s a launch and a slice of every tap. Same version (3.4.17)
   and the same theme as the old tw-config.js. Classes are found by
   scanning these files, so a class name must appear whole in them:
   `bg-${x}` built at runtime would not be found. */
module.exports = {
  content: ['./index.html', './boot.js', './src/**/*.jsx'],
  theme: {
    extend: {
      colors: {
        ink:    { 950: '#0a0a0b', 900: '#101012', 800: '#17171b', 700: '#1f1f24', 600: '#2a2a31', 500: '#3a3a44' },
        bone:   { 50: '#fafaf7', 100: '#f4f3ee', 200: '#e6e4dc', 300: '#c9c6b8', 400: '#9a9788' },
        deen:      '#10b981',
        tech:      '#22d3ee',
        combat:    '#ef4444',
        strategy:  '#f59e0b',
        character: '#a78bfa',
      },
      fontFamily: {
        display: ['Fraunces', 'ui-serif', 'Georgia', 'serif'],
        sans:    ['Manrope', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        mono:    ['"JetBrains Mono"', 'ui-monospace', 'monospace'],
      },
    },
  },
};
