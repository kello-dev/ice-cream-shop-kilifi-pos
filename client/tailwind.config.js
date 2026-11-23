/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        kilifi: {
          pink: '#D81B60',
          'pink-dark': '#AD1457',
          'pink-light': '#FCE4EC',
          cream: '#FFFDF7',
          'cream-warm': '#FDF6EC',
          'cream-border': '#F2E2D0',
          chocolate: '#3E2723',
          'chocolate-soft': '#6D4C41',
        },
      },
      fontFamily: {
        sans: ['"Plus Jakarta Sans"', 'system-ui', 'sans-serif'],
        display: ['"Fraunces"', 'Georgia', 'serif'],
      },
    },
  },
  plugins: [],
};
