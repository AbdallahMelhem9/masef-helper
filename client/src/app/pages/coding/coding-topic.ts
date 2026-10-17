import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { CodingProblem, CodingTopicDetail } from '../../core/models';
import { CodingList, PAGE } from './coding-list';
import { CodingRows } from './coding-rows';

const TOP_FIRMS = 12;
const TOP_TOPICS = 14;
const TOP_SUBS = 10;

// /coding/topics/:topic: one topic family (graph, DP...). Pick a sub-topic,
// see which firms ask it and what it is paired with, then narrow by either.
@Component({
  selector: 'app-coding-topic',
  imports: [RouterLink, CodingRows],
  templateUrl: './coding-topic.html',
  styleUrls: ['../teasers/teasers.css', './coding.css'],
})
export class CodingTopicPage extends CodingList implements OnInit {
  private route = inject(ActivatedRoute);

  topic = signal<CodingTopicDetail | null>(null);
  sub = signal('');
  firm = signal('');
  other = signal('');
  allFirms = signal(false);
  allTopics = signal(false);
  allSubs = signal(false);

  private match(p: CodingProblem, skip: 'firm' | 'other' | '') {
    return (
      (!this.sub() || p.topics.includes(this.sub())) &&
      (skip === 'firm' || !this.firm() || p.askedBy.includes(this.firm())) &&
      (skip === 'other' || !this.other() || p.topics.includes(this.other()))
    );
  }

  protected override scoped() {
    return this.problems().filter((p) => this.match(p, ''));
  }

  scopedSolved = computed(() => this.scoped().filter((p) => p.solved).length);

  // Firms ranked by how many of the selected problems they ask (ignoring the firm filter itself).
  firms = computed(() => {
    const n = new Map<string, { count: number; solved: number }>();
    for (const p of this.problems())
      if (this.match(p, 'firm'))
        for (const f of p.askedBy) {
          const e = n.get(f) ?? { count: 0, solved: 0 };
          e.count++;
          if (p.solved) e.solved++;
          n.set(f, e);
        }
    return [...n].map(([name, e]) => ({ name, ...e })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  });

  // Tags outside this family that come with the selected problems.
  others = computed(() => {
    const own = new Set(this.topic()?.subs.map((s) => s.tag));
    const n = new Map<string, number>();
    for (const p of this.problems()) if (this.match(p, 'other')) for (const t of p.topics) if (!own.has(t)) n.set(t, (n.get(t) ?? 0) + 1);
    return [...n].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count);
  });

  // The long tail of rare sub-topics stays folded, except the one picked.
  shownSubs = computed(() => {
    const subs = this.topic()?.subs ?? [];
    return this.allSubs() ? subs : subs.filter((s, i) => i < TOP_SUBS || s.tag === this.sub());
  });
  shownFirms = computed(() => (this.allFirms() ? this.firms() : this.firms().slice(0, TOP_FIRMS)));
  shownOthers = computed(() => (this.allTopics() ? this.others() : this.others().slice(0, TOP_TOPICS)));

  ngOnInit() {
    this.route.paramMap.subscribe((p) => {
      const key = p.get('topic')!;
      this.topic.set(null);
      this.error.set('');
      this.reset();
      this.sub.set(this.route.snapshot.queryParamMap.get('sub') ?? '');
      this.api
        .getCodingTopic(key)
        .then((t) => {
          this.topic.set(t);
          this.problems.set(t.problems);
        })
        .catch((err) => this.error.set(err?.error?.error || 'Could not load this topic'));
    });
  }

  private reset() {
    this.firm.set('');
    this.other.set('');
    this.shown.set(PAGE);
  }

  pick(sel: 'sub' | 'firm' | 'other', value: string) {
    const s = this[sel];
    s.set(s() === value ? '' : value);
    if (sel === 'sub') this.reset();
    this.shown.set(PAGE);
  }
}
