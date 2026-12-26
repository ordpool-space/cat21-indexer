import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterOutlet } from '@angular/router';

import { FamilyFooter } from './layout/family-footer/family-footer';
import { Header } from './layout/header/header';
import { OpenSendsNotice } from './shared/open-sends/open-sends-notice';

@Component({
    // eslint-disable-next-line @angular-eslint/component-selector
    selector: 'body',
    templateUrl: './app.html',
    styleUrl: './app.scss',
    imports: [
        Header,
        OpenSendsNotice,
        RouterOutlet,
        FamilyFooter,
    ],
    changeDetection: ChangeDetectionStrategy.OnPush
})
export class App {
}
