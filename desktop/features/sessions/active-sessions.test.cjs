'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { projectActiveTargets } = require('./active-sessions.cjs');
const target = { key:'selected', path:'/private/journal.jsonl', id:'native-id', cwd:'/project', identity:'inode-1' };
const row = { ...target, handle:'this-document-handle', title:'Saved chat', updatedAt:1, pinned:true };
test('active projection uses exact same-store native identity and receiving catalog handle, independent of pagination', () => {
  const snapshot = { byPath:new Map([[row.path,row]]), records:[] };
  const visible = projectActiveTargets(snapshot,'selected',[target,{...target,key:'different-profile-or-store'}]);
  assert.deepEqual(visible,[{handle:row.handle,id:row.id,cwd:row.cwd,title:row.title,updatedAt:1,pinned:true}]);
  assert.deepEqual(projectActiveTargets(snapshot,'', [target]),[]);
  assert.deepEqual(projectActiveTargets(undefined,'selected',[target]),[]);
});
test('unfiled, replaced, relocated, and ambiguous journals never receive a saved handle or raw native path', () => {
  for (const candidate of [{...row,identity:'replaced'}, {...row,cwd:'/other'}, {...row,id:'other'}, {...row,unavailableReason:'Ambiguous'}]) {
    assert.deepEqual(projectActiveTargets({byPath:new Map([[target.path,candidate]])}, 'selected', [target]),
      [{id:target.id,cwd:target.cwd}]);
  }
  assert.deepEqual(projectActiveTargets({byPath:new Map([[target.path,row]])},'selected',[{...target,identity:undefined}]),
    [{id:target.id,cwd:target.cwd}]);
  assert.deepEqual(projectActiveTargets({byPath:new Map()},'selected',[target]),[{id:target.id,cwd:target.cwd}]);
});
