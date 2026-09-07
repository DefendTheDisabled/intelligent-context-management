import eslint from "@eslint/js"
import tseslint from "@typescript-eslint/eslint-plugin"
import tsparser from "@typescript-eslint/parser"
import prettier from "eslint-config-prettier"

export default [
    eslint.configs.recommended,
    {
        files: ["**/*.ts"],
        languageOptions: {
            parser: tsparser,
            parserOptions: {
                project: "./tsconfig.json",
                tsconfigRootDir: import.meta.dirname,
            },
        },
        plugins: {
            "@typescript-eslint": tseslint,
        },
        rules: {
            // Type-aware rules — highest value for catching real bugs
            "@typescript-eslint/no-floating-promises": "error",
            "@typescript-eslint/no-misused-promises": "error",
            "@typescript-eslint/no-unsafe-assignment": "warn",
            "@typescript-eslint/no-unsafe-return": "warn",
            "@typescript-eslint/no-unsafe-call": "warn",
            "@typescript-eslint/no-unsafe-member-access": "warn",
            "@typescript-eslint/await-thenable": "error",
            "@typescript-eslint/require-await": "warn",

            // Standard quality rules
            "@typescript-eslint/no-unused-vars": [
                "warn",
                { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
            ],
            "no-unused-vars": "off", // Use TS version instead
            // Core no-redeclare mistakes TS overload signatures for duplicate implementations.
            "no-redeclare": "off",
            "@typescript-eslint/no-redeclare": "error",
            "no-undef": "off", // TypeScript handles this
            "no-empty": ["error", { allowEmptyCatch: true }], // Empty catches are intentional (config fallbacks, logger)
            "no-useless-assignment": "warn", // Downgrade: pre-existing patterns, not functional bugs

            // Complexity
            complexity: ["warn", { max: 30 }],
        },
    },
    {
        // Ignore generated files, dist, node_modules
        ignores: [
            "dist/",
            "node_modules/",
            "lib/prompts/_codegen/",
            "scripts/",
            "tests/",
            "Cai-work*",
        ],
    },
    prettier,
]
