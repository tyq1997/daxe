import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { Sidebar, SidebarTeamSection } from '../src/components/layout/shell.ts';

function parse(html: string): Document {
  return new JSDOM(`<!doctype html><html><body>${html}</body></html>`).window.document;
}

test('侧栏不渲染占位团队：无团队数据时不显示团队行', () => {
  const document = parse(Sidebar('expanded'));
  const slot = document.querySelector<HTMLElement>('[data-sidebar-team-slot]');
  assert.ok(slot, '应保留真实团队渲染槽');
  assert.equal(slot.querySelector('.sidebar-team__row'), null);
  assert.equal(slot.textContent?.includes('daxe'), false);
  assert.equal(slot.textContent?.includes('TAN'), false);
});

test('无团队时仅保留新建入口', () => {
  const document = parse(SidebarTeamSection([], null));
  assert.ok(document.querySelector('#team-add'));
  assert.equal(document.querySelector('.sidebar-team__row'), null);
});

test('有团队时按真实名称和 key 渲染团队区块', () => {
  const document = parse(
    SidebarTeamSection(
      [
        { id: 'team-1', name: '研发 & 设计', key: 'RD' },
        { id: 'team-2', name: '第二团队', key: 'SECOND', role: 'owner' },
      ],
      'team-2',
    ),
  );
  const key = document.querySelector<HTMLElement>('[data-sidebar-team-key]');
  const name = document.querySelector<HTMLElement>('[data-sidebar-team-name]');
  assert.equal(key?.textContent, 'SECOND');
  assert.equal(name?.textContent, '第二团队');
  const link = name?.closest('a');
  assert.equal(link?.getAttribute('href'), '#/team/home?teamId=team-2');
  assert.equal(link?.getAttribute('data-team-menu-id'), 'team-2');
});

test('团队名称和 key 做 HTML 转义', () => {
  const document = parse(SidebarTeamSection([{ id: 'team-1', name: '<b>团队</b>', key: 'A&B' }], 'team-1'));
  assert.equal(document.querySelector('b'), null);
  assert.equal(document.querySelector<HTMLElement>('[data-sidebar-team-name]')?.textContent, '<b>团队</b>');
  assert.equal(document.querySelector<HTMLElement>('[data-sidebar-team-key]')?.textContent, 'A&B');
});
