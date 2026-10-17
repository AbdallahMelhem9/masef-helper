import { Component, input } from '@angular/core';
import type { CodingList } from './coding-list';

// The filter bar and problem rows, shared by the firm and topic pages. All
// state and actions live on the page (`list`).
@Component({
  selector: 'app-coding-rows',
  templateUrl: './coding-rows.html',
  styleUrls: ['../teasers/teasers.css', './coding.css'],
})
export class CodingRows {
  list = input.required<CodingList>();
  askedLabel = input('Also asked by');
}
