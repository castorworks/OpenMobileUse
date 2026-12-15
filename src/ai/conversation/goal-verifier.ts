// A launch can time out on a chooser or splash screen, then succeed after another
// decision. Its recording slot expires immediately, but its goal lasts the turn.
export class GoalVerifier {
  private readonly pending = new Set<string>();
  private recoveredApp?: string;

  guardLaunch(targetApp: string) {
    if (this.pending.has(targetApp) || this.recoveredApp === targetApp)
      throw Error('APP_LAUNCH_ALREADY_ATTEMPTED');
  }

  expectForeground(targetApp: string) {
    this.pending.add(targetApp);
  }

  observeForeground(app: string) {
    // After leaving an observed app the user can legitimately ask to return.
    if (this.recoveredApp !== app) this.recoveredApp = undefined;
    if (this.pending.delete(app)) this.recoveredApp = app;
  }

  get unconfirmedApp() {
    return this.pending.values().next().value;
  }
}
