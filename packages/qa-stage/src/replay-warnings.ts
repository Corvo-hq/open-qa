// Keep hostile pages from growing manifest warnings indefinitely.
export class ReplayWarnings {
  private readonly entries = new Set<string>();
  private omitted = 0;
  add(warning: string) {
    const bounded = warning.slice(0, 1000);
    if (this.entries.has(bounded)) return;
    if (this.entries.size < 100) this.entries.add(bounded);
    else this.omitted++;
  }
  values() {
    return [...this.entries, ...(this.omitted ? [`${this.omitted} more warnings omitted`] : [])];
  }
}
