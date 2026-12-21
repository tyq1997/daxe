import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EMPTY_SELECTION, groupLabelsForPicker, toggleLabelForGroups, } from "./types.js";
function label(id, groupId, isExclusive = false) {
    return {
        id,
        name: id,
        color: '#5E6AD2',
        description: null,
        teamId: 'team-dcl',
        issueCount: 0,
        createdAt: '',
        updatedAt: '',
        version: 1,
        groupId,
        isExclusive,
        source: 'team',
    };
}
function group(id, position, isExclusive = false) {
    return {
        id,
        name: id,
        teamId: 'team-dcl',
        position,
        isExclusive,
        isActive: true,
        replacesGroupId: null,
        labelCount: 0,
        source: 'team',
        createdAt: '',
        updatedAt: '',
        version: 1,
    };
}
test('互斥组勾选新标签替换旧标签，其它组不受影响', () => {
    const labels = [label('a', 'g1', true), label('b', 'g1', true), label('c', 'g2')];
    const next = toggleLabelForGroups({ selected: ['a', 'c'], query: '' }, 'b', labels);
    assert.deepEqual(next.selected, ['c', 'b']);
    const removed = toggleLabelForGroups(next, 'b', labels);
    assert.deepEqual(removed.selected, ['c']);
    const otherGroup = toggleLabelForGroups({ selected: ['a', 'c'], query: '' }, 'c', labels);
    assert.deepEqual(otherGroup.selected, ['a']);
});
test('选择器按组排序展示，未分组放最后', () => {
    const labels = [label('ungrouped', null), label('c', 'g2'), label('a', 'g1')];
    const sections = groupLabelsForPicker(labels, [group('g2', 1), group('g1', 0)]);
    assert.deepEqual(sections.map((section) => section.group?.id ?? null), ['g1', 'g2', null]);
    assert.deepEqual(sections.map((section) => section.labels.map((item) => item.id)), [['a'], ['c'], ['ungrouped']]);
    assert.deepEqual(EMPTY_SELECTION, { selected: [], query: '' });
});
//# sourceMappingURL=label-groups.test.js.map