import { NavLink } from 'react-router-dom';
import { ChartIcon, HomeIcon, ListIcon, PersonRecordIcon, SettingsIcon } from './Icons';
import type { Me } from '../lib/types';

/// Two products, two sets of tabs.
///
/// A partnership has a shared ledger of transactions and reports built on its categories. An
/// individual account has neither: those screens read partnership tables and speak partnership
/// language, and putting them in front of someone keeping private records was how "Ledger" and
/// "Reports" became two more doors into the wrong product. What an individual account has is
/// their money, their people, and their settings.
const PARTNERSHIP_TABS = [
  { to: '/', label: 'Home', Icon: HomeIcon, end: true },
  { to: '/ledger', label: 'Ledger', Icon: ListIcon, end: false },
  { to: '/people', label: 'People', Icon: PersonRecordIcon, end: false },
  { to: '/reports', label: 'Reports', Icon: ChartIcon, end: false },
  { to: '/settings', label: 'Settings', Icon: SettingsIcon, end: false },
];

const INDIVIDUAL_TABS = [
  { to: '/', label: 'My money', Icon: HomeIcon, end: true },
  { to: '/people', label: 'People', Icon: PersonRecordIcon, end: false },
  { to: '/settings', label: 'Settings', Icon: SettingsIcon, end: false },
];

export function tabsFor(mode: Me['mode']) {
  return mode === 'individual' ? INDIVIDUAL_TABS : PARTNERSHIP_TABS;
}

export function BottomNav({ mode }: { mode: Me['mode'] }) {
  return (
    <nav className="bottom-nav" aria-label="Main">
      {tabsFor(mode).map(({ to, label, Icon, end }) => (
        <NavLink
          key={to}
          to={to}
          end={end}
          className={({ isActive }) => `nav-item${isActive ? ' nav-item--active' : ''}`}
        >
          {({ isActive }) => (
            <>
              {/* The active tab reads as filled by weighting the stroke rather than swapping
                  in a second set of solid glyphs. */}
              <Icon size={23} strokeWidth={isActive ? 2.5 : 1.9} />
              <span>{label}</span>
            </>
          )}
        </NavLink>
      ))}
    </nav>
  );
}
