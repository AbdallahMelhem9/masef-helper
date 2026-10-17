import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { ApiService } from '../../core/api.service';
import { CodingSummary, CodingTopic } from '../../core/models';

// /coding: the finance firms with LeetCode lists, grouped by kind of firm.
// /coding/topics: the same problems by topic family.
@Component({
  selector: 'app-coding-home',
  imports: [RouterLink],
  templateUrl: './coding-home.html',
  styleUrls: ['../teasers/teasers.css', './coding.css'],
})
export class CodingHome implements OnInit {
  private api = inject(ApiService);
  private route = inject(ActivatedRoute);

  view: 'firms' | 'topics' = this.route.snapshot.data['view'] ?? 'firms';
  data = signal<CodingSummary | null>(null);
  topics = signal<CodingTopic[] | null>(null);
  error = signal('');
  query = signal('');

  groups = computed(() => {
    const d = this.data();
    if (!d) return [];
    const q = this.query().trim().toLowerCase();
    return d.groups
      .map((g) => ({ ...g, firms: d.firms.filter((f) => f.group === g.key && (!q || f.name.toLowerCase().includes(q))) }))
      .filter((g) => g.firms.length);
  });

  ngOnInit() {
    this.api
      .getCoding()
      .then((d) => this.data.set(d))
      .catch((err) => this.error.set(err?.error?.error || 'Could not load the coding lists'));
    if (this.view === 'topics')
      this.api
        .getCodingTopics()
        .then((t) => this.topics.set(t))
        .catch((err) => this.error.set(err?.error?.error || 'Could not load the topics'));
  }

  pct(done: number, total: number): number {
    return total ? Math.round((100 * done) / total) : 0;
  }
}
