import { defineCheck } from 'orca/testing'

export default defineCheck({
  fresh: {},
  configured: {
    storage: {
      'skills.settings.v1': {
        defaultScope: 'global',
        defaultAgents: ['universal', 'codex'],
        defaultConflictPolicy: 'overwrite',
        maxBackups: 15
      }
    }
  }
})
