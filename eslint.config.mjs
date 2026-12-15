import tseslint from "typescript-eslint";

export default [
  { ignores: ["dist/**", "build/**", "release/**", "playwright-report/**", "test-results/**", ".claude/**"] },
  ...tseslint.configs.recommended,
];
