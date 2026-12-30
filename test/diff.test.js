import test from 'node:test'
import assert from 'node:assert/strict'
import { unifiedDiff } from '../src/provider.js'

test('builds a unified patch from GitCode compare statuses', () => {
  const patch = unifiedDiff([
    { filename: 'new.txt', status: 'added', patch: '@@ -0,0 +1 @@\n+hello\n' },
    { filename: 'old.txt', status: 'removed', patch: '@@ -1 +0,0 @@\n-bye\n' },
    { filename: 'after.txt', previous_filename: 'before.txt', status: 'renamed', patch: '@@ -1 +1 @@\n-a\n+b\n' },
  ])
  assert.match(patch, /diff --git a\/new\.txt b\/new\.txt\nnew file mode 100644\n--- \/dev\/null\n\+\+\+ b\/new\.txt/)
  assert.match(patch, /diff --git a\/old\.txt b\/old\.txt\ndeleted file mode 100644\n--- a\/old\.txt\n\+\+\+ \/dev\/null/)
  assert.match(patch, /rename from before\.txt\nrename to after\.txt/)
})

test('builds a unified patch from GitCode file responses', () => {
  const patch = unifiedDiff([
    {
      filename: 'README.md', old_path: 'README.md', new_path: 'README.md', new_file: false, deleted_file: false, renamed_file: false,
      patch: { diff: '@@ -1,2 +1,3 @@\n line\n+added\n line\n' },
    },
    { filename: 'new.txt', new_path: 'new.txt', new_file: true, b_mode: '100644', patch: { diff: '@@ -0,0 +1 @@\n+hello\n' } },
    { filename: 'old.txt', old_path: 'old.txt', new_file: false, deleted_file: true, a_mode: '100644', patch: { diff: '@@ -1 +0,0 @@\n-bye\n' } },
    { filename: 'renamed.txt', old_path: 'before.txt', new_path: 'after.txt', renamed_file: true, patch: { diff: '@@ -1 +1 @@\n-a\n+b\n' } },
    { filename: 'image.png', old_path: 'image.png', new_path: 'image.png', patch: { diff: '' }, too_large: false },
  ])
  assert.match(patch, /^diff --git a\/README\.md b\/README\.md\n--- a\/README\.md\n\+\+\+ b\/README\.md\n@@ -1,2 \+1,3 @@/)
  assert.match(patch, /diff --git a\/new\.txt b\/new\.txt\nnew file mode 100644\n--- \/dev\/null\n\+\+\+ b\/new\.txt\n@@ -0,0 \+1 @@/)
  assert.match(patch, /diff --git a\/old\.txt b\/old\.txt\ndeleted file mode 100644\n--- a\/old\.txt\n\+\+\+ \/dev\/null/)
  assert.match(patch, /rename from before\.txt\nrename to after\.txt/)
  assert.match(patch, /Binary files a\/image\.png and b\/image\.png differ/)
})
