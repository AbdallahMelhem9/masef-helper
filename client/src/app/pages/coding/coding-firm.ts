import { Component, OnInit, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { CodingFirmDetail } from '../../core/models';
import { CodingList, PAGE } from './coding-list';
import { CodingRows } from './coding-rows';

// /coding/:firm: one firm's problems, with a solved tick and private notes.
@Component({
  selector: 'app-coding-firm',
  imports: [RouterLink, CodingRows],
  templateUrl: './coding-firm.html',
  styleUrls: ['../teasers/teasers.css', './coding.css'],
})
export class CodingFirm extends CodingList implements OnInit {
  private route = inject(ActivatedRoute);

  firm = signal<CodingFirmDetail | null>(null);

  ngOnInit() {
    this.route.paramMap.subscribe((p) => {
      const slug = p.get('firm')!;
      this.firm.set(null);
      this.error.set('');
      this.shown.set(PAGE);
      this.api
        .getCodingFirm(slug)
        .then((f) => {
          this.firm.set(f);
          this.problems.set(f.problems);
        })
        .catch((err) => this.error.set(err?.error?.error || 'Could not load this firm'));
    });
  }
}
