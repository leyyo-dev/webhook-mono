import js from '@eslint/js';
import leyyo from '@leyyo/cli-eslint';
import vitest from '@vitest/eslint-plugin';
import prettier from 'eslint-config-prettier';
import jsdoc from 'eslint-plugin-jsdoc';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  {
    ignores: ['**/dist/', '**/coverage/', '**/src/assets/', '**/node_modules/'],
  },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      // Rules that need type information use the nearest tsconfig.json.
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // Type imports with `import type`; together with verbatimModuleSyntax this keeps the output explicit.
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/consistent-type-exports': 'error',
      '@typescript-eslint/no-import-type-side-effects': 'error',
      // Catches missing cases in switches over unions and enums.
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      // In a decorator-based platform, empty classes that carry decorators (e.g. @Injectable) are legitimate.
      '@typescript-eslint/no-extraneous-class': ['error', { allowWithDecorator: true }],
    },
  },
  // The size limits of Leyyo (leyyo/max-methods, leyyo/max-endpoints, max-params, complexity,
  // ...), all warn; change a limit below this line, e.g. 'leyyo/max-methods': ['warn', { max: 12 }].
  leyyo.configs.recommended,
  {
    // Public API documentation: every exported declaration of library and app sources needs JSDoc.
    files: ['workspaces/*/src/**/*.ts'],
    ...jsdoc.configs['flat/recommended-typescript-error'],
    rules: {
      ...jsdoc.configs['flat/recommended-typescript-error'].rules,
      'jsdoc/require-jsdoc': [
        'error',
        {
          publicOnly: true,
          require: {
            FunctionDeclaration: true,
            ClassDeclaration: true,
            MethodDefinition: true,
            ArrowFunctionExpression: true,
          },
          contexts: [
            'TSInterfaceDeclaration',
            'TSTypeAliasDeclaration',
            'TSEnumDeclaration',
            'ExportNamedDeclaration > VariableDeclaration',
          ],
          checkConstructors: false,
        },
      ],
      // Types come from TypeScript; @param/@returns are written only where they add information.
      'jsdoc/require-param': 'off',
      'jsdoc/require-returns': 'off',
    },
  },
  {
    files: ['**/test/**/*.ts'],
    ...vitest.configs.recommended,
  },
  {
    // Every it/test title starts with its id (`[webhook-t12] ...`); a describe carries none.
    files: ['**/test/**/*.ts'],
    rules: {
      // Tests assert with node:assert and testMatch of @leyyo/core/testing (the leyyo `tst` rule).
      'vitest/expect-expect': [
        'error',
        { assertFunctionNames: ['assert', 'assert.*', 'testMatch.*', 'expectTypeOf'] },
      ],
      'vitest/consistent-test-it': ['error', { fn: 'test', withinDescribe: 'test' }],
      // The second argument is the message shown on failure.
      'vitest/valid-expect': ['error', { maxArgs: 2 }],
      'vitest/valid-title': [
        'error',
        {
          mustMatch: {
            describe: ['^[^[]', 'A describe title carries no id'],
            it: ['^\\[[a-z0-9]+-t\\d+\\] ', 'Start the title with its id, e.g. [webhook-t12]'],
            test: ['^\\[[a-z0-9]+-t\\d+\\] ', 'Start the title with its id, e.g. [webhook-t12]'],
          },
        },
      ],
    },
  },
  {
    // The shared suites of @leyyo/webhook-testing are test sources too (node:assert, $test methods,
    // native errors standing in for third-party code), like `src/testing` in the recommended config.
    files: ['workspaces/testing/src/**/*.ts'],
    rules: {
      'leyyo/no-native-error': ['error', { allowCreate: true }],
      'leyyo/no-node-assert': 'off',
      'leyyo/test-only-call': 'off',
    },
  },
  {
    // Config files work with loosely typed external libraries.
    files: ['**/*.config.ts', 'vitest.shared.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
    },
  },
  prettier,
);
