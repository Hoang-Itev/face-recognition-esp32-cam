/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        smoke: {
          950: "#050608",
          900: "#08090C",
          850: "#0C0E12",
          800: "#111318",
          750: "#161A22",
          700: "#1E2230",
          600: "#2A2F3E",
        },
        ash: {
          500: "#8A8F9E",
          400: "#A8ADBB",
          300: "#C4C8D4",
          200: "#E2E4EA",
        },
        neon: {
          pink: "#FF2D95",
          cyan: "#00E5FF",
          orange: "#FF6B35",
          green: "#3DD68C",
          yellow: "#FFB703",
          red: "#FF433D",
        },
      },
      fontFamily: {
        sans: ["'Space Grotesk'", "system-ui", "sans-serif"],
        mono: ["'JetBrains Mono'", "monospace"],
      },
      boxShadow: {
        "glow-pink": "0 0 30px rgba(255,45,149,.35)",
        "glow-cyan": "0 0 30px rgba(0,229,255,.35)",
        "glow-green": "0 0 30px rgba(61,214,140,.35)",
        "panel": "0 20px 60px -20px rgba(0,0,0,.8)",
      },
      keyframes: {
        pulseGlow: {
          "0%,100%": { boxShadow: "0 0 0 0 rgba(61,214,140,.7)" },
          "70%": { boxShadow: "0 0 0 8px rgba(61,214,140,0)" },
        },
        fadeUp: {
          "0%": { opacity: "0", transform: "translateY(12px)" },
          "100%": { opacity: "1", transform: "translateY(0)" },
        },
      },
      animation: {
        "pulse-glow": "pulseGlow 1.6s infinite",
        "fade-up": "fadeUp .5s ease-out forwards",
      },
    },
  },
  plugins: [],
};