import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isInjectedGitConfigEnvKey } from '../src/host/git-config-env.js'

test('isInjectedGitConfigEnvKey matches only the command-line Git config group case-insensitively', () => {
  for (const key of [
    'GIT_CONFIG_COUNT', 'git_config_count',
    'GIT_CONFIG_PARAMETERS', 'Git_Config_Parameters',
    'GIT_CONFIG_KEY_0', 'Git_Config_Key_10',
    'GIT_CONFIG_VALUE_0', 'git_config_value_10',
  ]) {
    assert.equal(isInjectedGitConfigEnvKey(key), true, key)
  }
  for (const key of [
    'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM',
    'GIT_CONFIG_KEY_', 'GIT_CONFIG_KEY_foo', 'PATH', '', null, undefined,
  ]) {
    assert.equal(isInjectedGitConfigEnvKey(key), false, String(key))
  }
})
