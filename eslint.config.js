import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/*.js", "poller/out/**", "poller/seed/**"] },
  ...tseslint.configs.recommended,
  {
    files: ["poller/**/*.ts", "tests/poller/**/*.ts"],
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
);
