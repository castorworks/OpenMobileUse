import { learnGuide } from '../../guides/index.js';
import type { ModelProfile } from '../../ai/models/chat.js';
import { requireProfile } from '../../service/runs/submission.js';
import { ApiError, requirePermission } from '../../storage/api-data.js';
import { guideTag, type GuideLibrary } from '../../storage/guides.js';
import { paginate } from '../pagination.js';
import type { Handler } from './types.js';

export function guideRoutes(guides: GuideLibrary, profiles: ModelProfile[]): Record<string, Handler> {
  const learning = new Set<string>();
  return {
    listGuides({ grant, parameters, send }) {
      send(200, paginate(guides.list(grant!), parameters, 'guides', item => item.id, true));
    },
    getGuide({ grant, parameters, send }) {
      const guide = guides.get(grant!, String(parameters.guideId));
      send(200, guide, { ETag: guideTag(guide) });
    },
    createGuide({ grant, body, send }) {
      const guide = guides.save(grant!, (body as { markdown: string }).markdown);
      send(201, guide, { ETag: guideTag(guide), Location: '/api/guides/' + guide.id });
    },
    updateGuide({ grant, body, parameters, send }) {
      const guide = guides.save(grant!, (body as { markdown: string }).markdown,
        { id: String(parameters.guideId), tag: String(parameters['If-Match']) });
      send(200, guide, { ETag: guideTag(guide) });
    },
    deleteGuide({ grant, parameters, send }) {
      guides.remove(grant!, String(parameters.guideId), String(parameters['If-Match']));
      send(204);
    },
    async learnGuideDraft({ grant, body, send, response }) {
      // Learning consumes a model request but never opens a device session,
      // creates a run or installs the returned draft.
      requirePermission(grant!, 'runs:submit');
      const input = body as { goal: string; recording: unknown; language?: string; modelProfile?: string };
      const profile = requireProfile(profiles, input.modelProfile);
      const subject = grant!.subject;
      if (learning.has(subject)) throw new ApiError(429, 'GUIDE_LEARNING_BUSY');
      const controller = new AbortController();
      const cancel = () => controller.abort();
      response.once('close', cancel);
      learning.add(subject);
      try {
        const draft = await learnGuide(input, profile, controller.signal);
        send(200, { markdown: draft.markdown });
      } finally {
        response.off('close', cancel);
        learning.delete(subject);
      }
    },
  };
}
