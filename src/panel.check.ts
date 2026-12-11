import { defineCheck } from 'orca/testing'
import {
  createMockRequests,
  createWorld,
  deployedState,
  emptyState,
  SEARCH_HITS
} from './fixtures.ts'

const installedWorld = createWorld()
const deployedWorld = createWorld({ state: deployedState() })
const discoverWorld = createWorld()
const backupWorld = createWorld()
const emptyWorld = createWorld({ state: emptyState() })

/**
 * Five renders of the panel: the installed inventory, the same inventory with one
 * folder deployed across several agent roots, Discover with results already
 * searched, Agents & Backups, and an empty global-only market.
 */
export default defineCheck({
  installed: {
    requests: createMockRequests(installedWorld)
  },
  deployed: {
    requests: createMockRequests(deployedWorld)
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
