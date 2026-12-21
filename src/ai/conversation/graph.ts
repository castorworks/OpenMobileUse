import { Annotation, END, START, StateGraph } from '@langchain/langgraph';

function automaticTracing() {
  return ['LANGSMITH_TRACING_V2', 'LANGCHAIN_TRACING_V2', 'LANGSMITH_TRACING',
    'LANGCHAIN_TRACING', 'LANGCHAIN_VERBOSE'].some(key => process.env[key] === 'true');
}

type Stage = 'observe' | 'decide' | 'act' | 'retry';
type Route = Stage | typeof END;
const Routing = Annotation.Root({ next: Annotation<Route>() });
type State = typeof Routing.State;

type ConversationFlow<Round, Selection, Result> = {
  checkTime(): void;
  observe(): Promise<{ round: Round } | Result | undefined>;
  decide(round: Round): Promise<Selection | undefined>;
  act(round: Round, selection: Selection): Promise<Result | undefined>;
  retryResult(result: Result): string | undefined;
  retryError(error: unknown): string | undefined;
  retry(code: string): Promise<void>;
};

// Only a route crosses a graph boundary. In particular the phone, screenshot,
// dialogue, pending action and original errors stay local to this invocation.
export async function runConversationGraph<Round, Selection, Result extends { status: string }>(
  flow: ConversationFlow<Round, Selection, Result>,
): Promise<Result> {
  let current: { round: Round; selection?: Selection } | undefined;
  let retryCode: string;
  let terminal: { result: Result } | { error: unknown } | undefined;

  function settle(result?: Result): Route {
    if (!result) return 'observe';
    const code = flow.retryResult(result);
    if (code) {
      retryCode = code;
      return 'retry';
    }
    terminal = { result };
    return END;
  }

  function node(stage: Stage, run: () => Promise<Route>) {
    return async (): Promise<State> => {
      try {
        // Each device/model operation uses the same bounded signal. Let it
        // finish accounting for dispatch before honoring abort at the next node.
        flow.checkTime();
        return { next: await run() };
      } catch (error) {
        const code = stage !== 'retry' && flow.retryError(error);
        if (code) {
          retryCode = code;
          return { next: 'retry' };
        }
        terminal = { error };
        return { next: END };
      }
    };
  }

  const nodes = {
    observe: node('observe', async () => {
      current = undefined;
      const observed = await flow.observe();
      if (!observed || 'status' in observed) return settle(observed);
      current = observed;
      return 'decide';
    }),
    decide: node('decide', async () => {
      if (!current) throw Error('MISSING_OBSERVATION');
      current.selection = await flow.decide(current.round);
      return current.selection === undefined ? 'observe' : 'act';
    }),
    act: node('act', async () => {
      if (current?.selection === undefined) throw Error('MISSING_DECISION');
      const { round, selection } = current;
      current = undefined;
      return settle(await flow.act(round, selection));
    }),
    retry: node('retry', async () => {
      current = undefined;
      await flow.retry(retryCode);
      return 'observe';
    }),
  };
  const initial: State = { next: 'observe' };
  // LangChain can enable callbacks from the environment even with callbacks: [].
  // Select the local scheduler *before* starting. Never restart a running graph.
  if (automaticTracing()) {
    let state = initial;
    while (state.next !== END) state = await nodes[state.next]();
  } else {
    const route = ({ next }: State) => next;
    const graph = new StateGraph(Routing)
      .addNode('observe', nodes.observe)
      .addNode('decide', nodes.decide)
      .addNode('act', nodes.act)
      .addNode('retry', nodes.retry)
      .addEdge(START, 'observe')
      .addConditionalEdges('observe', route, ['observe', 'decide', 'retry', END])
      .addConditionalEdges('decide', route, ['observe', 'act', 'retry', END])
      .addConditionalEdges('act', route, ['observe', 'retry', END])
      .addConditionalEdges('retry', route, ['observe', END])
      .compile({ checkpointer: false });
    // The existing wall-clock deadline governs long sessions, not a step cap.
    await graph.invoke(initial, { callbacks: [], recursionLimit: Number.MAX_SAFE_INTEGER });
  }
  if (!terminal) throw Error('MISSING_CONVERSATION_RESULT');
  if ('error' in terminal) throw terminal.error;
  return terminal.result;
}

type VideoStage = 'search' | 'filter' | 'collect' | 'deduplicate' | 'summarize';
type VideoRoute = VideoStage | typeof END;
const VideoRouting = Annotation.Root({ next: Annotation<VideoRoute>() });

// A node owns its local evidence. No screenshot, tool argument or phone
// object enters the graph state. An unsupported layout exits to normal chat.
export async function runVideoGraph(
  nodes: Record<VideoStage, () => Promise<VideoStage | undefined>>, check: () => void,
) {
  const run = (stage: VideoStage) => async (): Promise<typeof VideoRouting.State> => {
    check();
    return { next: await nodes[stage]() ?? END };
  };
  const initial: typeof VideoRouting.State = { next: 'search' };
  if (automaticTracing()) {
    let state = initial;
    while (state.next !== END) state = await run(state.next)();
    return;
  }
  const route = ({ next }: typeof VideoRouting.State) => next;
  const graph = new StateGraph(VideoRouting)
    .addNode('search', run('search'))
    .addNode('filter', run('filter'))
    .addNode('collect', run('collect'))
    .addNode('deduplicate', run('deduplicate'))
    .addNode('summarize', run('summarize'))
    .addEdge(START, 'search')
    .addConditionalEdges('search', route, ['search', 'filter', END])
    .addConditionalEdges('filter', route, ['collect', END])
    .addConditionalEdges('collect', route, ['deduplicate', END])
    .addConditionalEdges('deduplicate', route, ['collect', 'summarize', END])
    .addEdge('summarize', END)
    .compile({ checkpointer: false });
  await graph.invoke(initial, { callbacks: [], recursionLimit: 32 });
}
