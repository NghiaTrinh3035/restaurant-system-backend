// @ts-check
import eslint from '@eslint/js';
import sonarjs from 'eslint-plugin-sonarjs';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const sonarjsRecommendedRules = Object.fromEntries(
  Object.entries(sonarjs.configs.recommended.rules ?? {}).map(([rule, setting]) => {
    if (setting === 'warn' || setting === 1) {
      return [rule, 'error'];
    }
    if (Array.isArray(setting) && (setting[0] === 'warn' || setting[0] === 1)) {
      return [rule, ['error', ...setting.slice(1)]];
    }
    return [rule, setting];
  }),
);

export default tseslint.config(
  {
    ignores: ['eslint.config.mjs'],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    files: ['src/**/*.ts'],
    ignores: ['**/*.spec.ts'],
    plugins: {
      sonarjs,
    },
    rules: sonarjsRecommendedRules,
  },
  {
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.jest,
      },
      sourceType: 'commonjs',
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-floating-promises': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',
    },
  },
);
