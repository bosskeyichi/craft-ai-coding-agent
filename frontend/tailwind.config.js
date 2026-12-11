import animate from 'tailwindcss-animate';

/**
 * Tailwind 配置：只做“语义名 → CSS 变量”的映射，不出现任何色值。
 * 事实来源仍是 src/styles/tokens.css；这里的 --ui-* 在 globals.css 里一对一指向既有令牌，
 * 因此切换深/浅色档时 Tailwind 的 bg-background / text-foreground 自动跟随，无需 dark: 覆盖。
 */
/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  corePlugins: {
    // 关掉 Tailwind 的全局 reset：它会把 button/input/svg/ul 的既有观感一起改掉
    // （svg 变 block、按钮底色被清空、列表符号回退），与“不破坏现有界面”直接冲突。
    // shadcn 组件真正依赖的只有边框默认值，那几条在 globals.css 的 base 层里精确补上。
    preflight: false,
  },
  theme: {
    extend: {
      colors: {
        background: 'var(--ui-background)',
        foreground: 'var(--ui-foreground)',
        card: { DEFAULT: 'var(--ui-card)', foreground: 'var(--ui-card-foreground)' },
        popover: { DEFAULT: 'var(--ui-popover)', foreground: 'var(--ui-popover-foreground)' },
        primary: { DEFAULT: 'var(--ui-primary)', foreground: 'var(--ui-primary-foreground)' },
        secondary: { DEFAULT: 'var(--ui-secondary)', foreground: 'var(--ui-secondary-foreground)' },
        muted: { DEFAULT: 'var(--ui-muted)', foreground: 'var(--ui-muted-foreground)' },
        accent: { DEFAULT: 'var(--ui-accent)', foreground: 'var(--ui-accent-foreground)' },
        destructive: { DEFAULT: 'var(--ui-destructive)', foreground: 'var(--ui-destructive-foreground)' },
        border: 'var(--ui-border)',
        input: 'var(--ui-input)',
        ring: 'var(--ui-ring)',
        overlay: 'var(--ui-overlay)',
      },
      borderRadius: {
        lg: 'var(--ui-radius-lg)',
        md: 'var(--ui-radius-md)',
        sm: 'var(--ui-radius-sm)',
      },
      fontFamily: {
        sans: 'var(--sans)',
        mono: 'var(--mono)',
      },
      height: {
        control: 'var(--control-h)',
      },
    },
  },
  plugins: [animate],
};
