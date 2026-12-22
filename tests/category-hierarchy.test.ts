import { describe, expect, it } from 'vitest';
import {
  buildOwnerHierarchy,
  expandCategorySyncIds,
  resolveTxCategory,
} from '../src/lib/category-hierarchy';

describe('category hierarchy', () => {
  const hierarchy = buildOwnerHierarchy([
    { sync_id: 'food', name: '餐饮', kind: 'expense', level: 1, parent_name: null, parent_sync_id: null },
    { sync_id: 'lunch', name: '午餐', kind: 'expense', level: 2, parent_name: '餐饮', parent_sync_id: 'food' },
    { sync_id: 'dinner', name: '晚餐', kind: 'expense', level: 2, parent_name: '餐饮', parent_sync_id: null },
    { sync_id: 'other', name: '其他', kind: 'expense', level: 1, parent_name: null, parent_sync_id: null },
  ]);

  it('expands a parent to all descendants but keeps a child child-only', () => {
    expect([...expandCategorySyncIds([hierarchy], ['food']).matchedSyncIds].sort())
      .toEqual(['dinner', 'food', 'lunch']);
    expect([...expandCategorySyncIds([hierarchy], ['lunch']).matchedSyncIds])
      .toEqual(['lunch']);
  });

  it('resolves modern parent ids and legacy parent names to the root', () => {
    expect(resolveTxCategory(hierarchy, { categorySyncId: 'lunch' }).parent?.name).toBe('餐饮');
    expect(resolveTxCategory(hierarchy, { categorySyncId: 'dinner' }).parent?.name).toBe('餐饮');
    expect(resolveTxCategory(hierarchy, { categorySyncId: 'other' }).parent).toBeNull();
  });
});
