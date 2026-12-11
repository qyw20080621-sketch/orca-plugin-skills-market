import { defineCheck } from 'orca/testing'
import {
  createMockRequests,
  createWorld,
  emptyState,
  SEARCH_HITS
} from './fixtures.ts'

const installedWorld = createWorld()
const discoverWorld = createWorld()
const backupWorld = createWorld()
const emptyWorld = createWorld({ state: emptyState() })

/**
 * Four renders of the panel: the installed inventory, Discover with results
 * already searched, Agents & Backups, and an empty global-only market.
 */
export default defineCheck({
  installed: {
    requests: createMockRequests(installedWorld)
  },
  discover: {
    persisted: {
      plugin: {
        'skills-market.tab.v1': 'discover',
        'skills-market.search.v1': {
          status: 'ready',
          query: 'design',
          skills: SEARCH_HITS,
          message: null
        }
      },
      workspace: { 'skills-market.query.v1': 'design' }
    },
    requests: createMockRequests(discoverWorld)
  },
  backups: {
    persisted: {
      plugin: { 'skills-market.tab.v1': 'agents' }
    },
    requests: createMockRequests(backupWorld)
  },
  empty: {
    requests: createMockRequests(emptyWorld)
  }
})
