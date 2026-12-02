/* Tailwind Play config — a file rather than inline script, for the CSP. */
tailwind.config = {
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
    }
  }
}
