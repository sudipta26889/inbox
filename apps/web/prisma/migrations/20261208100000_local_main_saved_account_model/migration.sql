-- The gateway renamed the local model: move saved choices to the new alias.
UPDATE "User" SET "aiModel" = 'local/main' WHERE "aiProvider" = 'litellm' AND "aiModel" = 'recursivesi/flint';
