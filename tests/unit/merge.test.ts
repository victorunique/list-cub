import { describe, it, expect } from 'vitest';
import { mergeListSnapshots, type MergeableItem } from '../../src/domain/index.js';

function makeItem(overrides: Partial<MergeableItem> & { id: string; name: string }): MergeableItem {
  return {
    listId: 'lst_1',
    isUntitled: false,
    note: null,
    unit: null,
    quantity: null,
    bought: null,
    checked: false,
    unavailable: false,
    position: 1000,
    revision: 1,
    hasPhoto: false,
    photoRevision: null,
    ...overrides,
  };
}

function makeIdGen() {
  let seq = 1;
  return (prefix: string) => `${prefix}_${seq++}`;
}

describe('Domain: 3-way auto-merge engine (mergeListSnapshots)', () => {
  it('propagates unilateral local adds, edits, deletes and remote adds without conflicts', () => {
    const milk = makeItem({ id: 'i_milk', name: 'Milk', quantity: '2', bought: '0', unit: 'bottle', position: 1000 });
    const eggs = makeItem({ id: 'i_eggs', name: 'Eggs', quantity: '12', bought: '0', position: 2000 });
    const bread = makeItem({ id: 'i_bread', name: 'Bread', position: 3000 });

    const base = [milk, eggs, bread];

    // Local edits milk, deletes bread, adds butter
    const local = [
      { ...milk, bought: '1' },
      eggs,
      makeItem({ id: 'i_butter', name: 'Butter', position: 4000 }),
    ];

    // Remote adds apples (leaves milk, eggs, bread untouched)
    const remote = [
      milk,
      eggs,
      bread,
      makeItem({ id: 'i_apples', name: 'Apples', position: 4000 }),
    ];

    const res = mergeListSnapshots(base, local, remote, makeIdGen());
    expect(res.conflicts).toEqual({});
    expect(res.deletes).toEqual(['i_bread']);
    expect(res.creates.map((c) => c.id)).toEqual(['i_butter']);
    expect(res.updates).toHaveLength(1);
    expect(res.updates[0]).toMatchObject({ id: 'i_milk', bought: '1' });
    expect(res.mergedItems.map((i) => i.name)).toEqual(['Milk', 'Eggs', 'Apples', 'Butter']);
  });

  it('keeps BOTH versions and assigns shared conflict groupId when both sides edit the same item differently', () => {
    const base = [makeItem({ id: 'i_milk', name: 'Milk', quantity: '2', bought: '0', unit: 'bottle' })];
    const local = [makeItem({ id: 'i_milk', name: 'Oat Milk', quantity: '3', bought: '0', unit: 'bottle' })];
    const remote = [makeItem({ id: 'i_milk', name: 'Whole Milk', quantity: '2', bought: '1', unit: 'bottle', revision: 2 })];

    const res = mergeListSnapshots(base, local, remote, makeIdGen());

    expect(res.mergedItems).toHaveLength(2);
    expect(res.mergedItems[0]).toMatchObject({ id: 'i_milk', name: 'Whole Milk', bought: '1' });
    expect(res.mergedItems[1]).toMatchObject({ name: 'Oat Milk', quantity: '3' });
    const copyId = res.mergedItems[1]!.id;
    expect(copyId).not.toBe('i_milk');

    expect(res.creates).toHaveLength(1);
    expect(res.creates[0]).toMatchObject({ id: copyId, name: 'Oat Milk', quantity: '3' });
    expect(res.updates).toHaveLength(0);
    expect(res.deletes).toHaveLength(0);

    expect(res.conflicts['i_milk']).toMatchObject({ side: 'remote', reason: 'both_modified' });
    expect(res.conflicts[copyId]).toMatchObject({ side: 'local', reason: 'both_modified' });
    expect(res.conflicts['i_milk']!.groupId).toBe(res.conflicts[copyId]!.groupId);
  });

  it('converges silently without conflict when both sides made the exact same edit', () => {
    const base = [makeItem({ id: 'i_bread', name: 'Bread', checked: false })];
    const local = [makeItem({ id: 'i_bread', name: 'Bread', checked: true })];
    const remote = [makeItem({ id: 'i_bread', name: 'Bread', checked: true, revision: 2 })];

    const res = mergeListSnapshots(base, local, remote, makeIdGen());
    expect(res.mergedItems).toHaveLength(1);
    expect(res.conflicts).toEqual({});
    expect(res.creates).toHaveLength(0);
    expect(res.updates).toHaveLength(0);
    expect(res.deletes).toHaveLength(0);
  });

  it('preserves local edited item with conflict highlight when remote deleted or finished it', () => {
    const base = [makeItem({ id: 'i_milk', name: 'Milk', quantity: '2', bought: '0' })];
    const local = [makeItem({ id: 'i_milk', name: 'Milk', quantity: '4', bought: '0' })];
    const remote: MergeableItem[] = []; // remote finished shopping

    const res = mergeListSnapshots(base, local, remote, makeIdGen());
    expect(res.mergedItems).toHaveLength(1);
    expect(res.mergedItems[0]).toMatchObject({ id: 'i_milk', quantity: '4' });
    expect(res.creates).toHaveLength(1);
    expect(res.conflicts['i_milk']).toMatchObject({ side: 'local', reason: 'deleted_remotely' });
  });

  it('preserves remote edited item with conflict highlight when local deleted or finished it', () => {
    const base = [makeItem({ id: 'i_milk', name: 'Milk', quantity: '2', bought: '0' })];
    const local: MergeableItem[] = []; // local finished shopping
    const remote = [makeItem({ id: 'i_milk', name: 'Milk', quantity: '5', bought: '0', revision: 2 })];

    const res = mergeListSnapshots(base, local, remote, makeIdGen());
    expect(res.mergedItems).toHaveLength(1);
    expect(res.mergedItems[0]).toMatchObject({ id: 'i_milk', quantity: '5' });
    expect(res.deletes).toHaveLength(0);
    expect(res.conflicts['i_milk']).toMatchObject({ side: 'remote', reason: 'deleted_locally' });
  });
});
