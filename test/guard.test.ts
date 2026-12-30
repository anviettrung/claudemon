import { expect, test } from 'bun:test';
import { configureGuard, unattendedBlock } from '../src/guard.ts';

test('session tự chạy: chặn push, tool MCP ghi và danh sách cấm riêng', () => {
  expect(unattendedBlock('Bash', { command: 'git push origin HEAD' })).toBeTruthy();
  expect(unattendedBlock('Bash', { command: 'git status' })).toBeNull();
  expect(unattendedBlock('mcp__claudemon__todo_report', {})).toBeNull();
  expect(unattendedBlock('mcp__shop__get_order', {})).toBeNull();
  expect(unattendedBlock('mcp__shop__create_order', {})).toBeTruthy();
  expect(unattendedBlock('Skill', { skill: 'deploy' })).toBeNull();
  configureGuard({ skills: ['/deploy'], mcpServers: ['shop'] });
  expect(unattendedBlock('Skill', { skill: 'deploy' })).toBeTruthy();
  expect(unattendedBlock('mcp__shop__get_order', {})).toBeTruthy();
});
