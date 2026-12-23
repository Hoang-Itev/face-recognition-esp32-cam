/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        paper: {
          50: "#FFFDF9",
          100: "#FAF6EE",
          200: "#F4F1EA",
          300: "#EDE8DD",
          400: "#DFD9CE",
          500: "#C9C1B2",
        },
        graphite: {
          DEFAULT: "#1A1916",
          2: "#6B665C",
          3: "#9A9488",
        },
        accent: {
          DEFAULT: "#D94E28",
          hi: "#B93E1C",
          lo: "#9A2F12",
          soft: "rgba(217, 78, 40, 0.12)",
        },
        success: {
          DEFAULT: "#16794C",
          soft: "rgba(22, 121, 76, 0.12)",
        },
        warn: {
          DEFAULT: "#B86B00",
          soft: "rgba(184, 107, 0, 0.12)",
        },
        danger: {
          DEFAULT: "#C2272D",
          soft: "rgba(194, 39, 45, 0.12)",
        },
        info: {
          DEFAULT: "#1D5B79",
          soft: "rgba(29, 91, 121, 0.12)",
        },
        manual: {
          DEFAULT: "#6B5B9A",
          soft: "rgba(107, 91, 154, 0.12)",
        },
      },
      fontFamily: {
        sans: ['"Plus Jakarta Sans"', "system-ui", "-apple-system", "sans-serif"],
        mono: ['"JetBrains Mono"', "ui-monospace", "SFMono-Regular", "monospace"],
      },
      borderRadius: {
        xs: "2px",
        sm: "4px",
        md: "6px",
        lg: "10px",
        pill: "999px",
      },
      boxShadow: {
        "elev-0": "0 0 0 1px #DFD9CE",
        "elev-1": "0 0 0 1px #DFD9CE, 0 1px 3px rgba(26, 25, 22, 0.04)",
        "elev-2": "0 4px 12px rgba(26, 25, 22, 0.08), 0 0 0 1px rgba(201, 193, 178, 0.65)",
        "elev-3": "0 12px 32px rgba(26, 25, 22, 0.14), 0 0 0 1px rgba(201, 193, 178, 0.7)",
      },
      transitionDuration: {
        fast: "120ms",
        std: "200ms",
        emphasis: "300ms",
        slow: "400ms",
      },
      transitionTimingFunction: {
        std: "cubic-bezier(0.2, 0, 0, 1)",
        enter: "cubic-bezier(0, 0, 0.2, 1)",
        exit: "cubic-bezier(0.4, 0, 1, 1)",
        spring: "cubic-bezier(0.34, 1.56, 0.64, 1)",
      },
    },
  },
  plugins: [],
};