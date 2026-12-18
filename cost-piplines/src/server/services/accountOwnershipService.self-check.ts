import assert from 'node:assert/strict';
import {
  buildAzureOwnershipIndex,
  buildAzureSubscriptionOwnerDirectory,
  expandCorporateEmailAliases,
  extractEmails,
  formatOwnerNameFromEmail,
  isGenericAlertEmail,
  normalizeSubscriptionId,
  resolveAzureAlertRecipients,
  resolveAzureFallbackEmails,
  resolveAzureOwnerDisplay,
  resolveGlobalAlertCcEmails,
  SHARED_ADMIN_SUB_THRESHOLD,
  type AzureBudgetContactRow,
  type RawRgRow,
  type RawRbacRow,
  type RawSubRow,
  type ResolvedPrincipal,
} from './accountOwnershipService.ts';

function runSelfCheck() {
  // 1. Multi-email extraction & normalization
  assert.deepEqual(extractEmails('Nitesh.1.Sharma@coforge.com, ANIL.PAREEK@coforge.com; nitesh.1.sharma@coforge.com'), [
    'nitesh.1.sharma@coforge.com',
    'anil.pareek@coforge.com',
  ]);
  assert.deepEqual(extractEmails('Ranjith Dandala'), []);
  assert.deepEqual(extractEmails(null), []);

  // 2. Subscription ID normalization
  assert.equal(normalizeSubscriptionId('/subscriptions/34D9F509-17D3-4909-89E8-21BF8E4C5C5E/'), '34d9f509-17d3-4909-89e8-21bf8e4c5c5e');
  assert.equal(normalizeSubscriptionId('62C20A69-3D5B-4384-AE1F-0BBBACCF912D'), '62c20a69-3d5b-4384-ae1f-0bbbaccf912d');

  // 3. Azure ownership index across Subscription/RG RBAC + Subscription/RG tags
  const subs: RawSubRow[] = [
    {
      subscriptionId: 'sub-1',
      name: 'Adecco-Coforge',
      state: 'Enabled',
      tags: {
        'Owner Name': 'Nitesh.1.Sharma@coforge.com, ANIL.PAREEK@coforge.com',
        'Requestor Name': 'Nitesh.1.Sharma@coforge.com',
        'Project Code': '14560-DE-SZ4-FP',
        'Cost Code': '0082997799',
        Env: 'Prod',
      },
    },
    {
      subscriptionId: 'sub-2',
      name: 'Abu Dhabi Distribution Company',
      state: 'Enabled',
      tags: {},
    },
  ];

  const rgs: RawRgRow[] = [
    {
      subscriptionId: 'sub-2',
      name: 'RG_ADDC',
      location: 'uaenorth',
      tags: { 'Project Owner': 'ranjith.dandala@coforge.com' },
    },
  ];

  const rbacRows: RawRbacRow[] = [
    {
      subscriptionId: 'sub-1',
      scope: '/subscriptions/sub-1',
      principalId: 'p-nitesh',
      principalType: 'User',
    },
    {
      subscriptionId: 'sub-2',
      scope: '/subscriptions/sub-2/resourceGroups/RG_ADDC',
      principalId: 'p-amit',
      principalType: 'User',
    },
    {
      subscriptionId: 'sub-2',
      scope: '/subscriptions/sub-2/resourceGroups/RG_ADDC/providers/Microsoft.Compute/virtualMachines/vm1',
      principalId: 'p-vm-only',
      principalType: 'User',
    },
  ];

  const principals = new Map<string, ResolvedPrincipal>([
    ['p-nitesh', { displayName: 'Nitesh Sharma', emailOrUpn: 'Nitesh.1.Sharma@coforge.com' }],
    ['p-amit', { displayName: 'Amit Sharma', emailOrUpn: 'amit.26.sharma@coforge.com' }],
    ['p-vm-only', { displayName: 'VM Only', emailOrUpn: 'vmonly@coforge.com' }],
  ]);

  const index = buildAzureOwnershipIndex(subs, rgs, rbacRows, principals);

  const niteshAccounts = index.get('nitesh.1.sharma@coforge.com') || [];
  assert.equal(niteshAccounts.length, 1);
  assert.equal(niteshAccounts[0].accountId, 'sub-1');
  assert.equal(niteshAccounts[0].projectCode, '14560-DE-SZ4-FP');
  assert.equal(niteshAccounts[0].costCode, '0082997799');
  assert.deepEqual(niteshAccounts[0].ownershipSources, [
    'RBAC Owner (Subscription)',
    'Subscription Tag: Owner Name',
    'Subscription Tag: Requestor Name',
  ]);

  const anilAccounts = index.get('anil.pareek@coforge.com') || [];
  assert.equal(anilAccounts.length, 1);
  assert.deepEqual(anilAccounts[0].ownershipSources, ['Subscription Tag: Owner Name']);

  const amitAccounts = index.get('amit.26.sharma@coforge.com') || [];
  assert.equal(amitAccounts.length, 1);
  assert.equal(amitAccounts[0].accountId, 'sub-2');
  assert.deepEqual(amitAccounts[0].ownershipSources, ['RBAC Owner (RG: RG_ADDC)']);

  const ranjithAccounts = index.get('ranjith.dandala@coforge.com') || [];
  assert.equal(ranjithAccounts.length, 1);
  assert.deepEqual(ranjithAccounts[0].ownershipSources, ['RG Tag: Project Owner (RG_ADDC)']);

  // Resource-level RBAC scope and unrelated users should not appear
  assert.equal(index.get('vmonly@coforge.com'), undefined);
  assert.equal(index.get('stranger@coforge.com'), undefined);

  // 4. Reverse subscription owner directory (excluding ServicePrincipal by principalType and @odata.type)
  const dirSubs: RawSubRow[] = [
    {
      subscriptionId: 'sub-curated',
      name: 'Curated Sub',
      tags: { Owner: 'sub-tag@coforge.com' },
    },
    {
      subscriptionId: 'sub-rbac',
      name: 'RBAC Only Sub',
      tags: {},
    },
    {
      subscriptionId: 'sub-empty',
      name: 'Cross Tenant Sub',
      tags: {},
    },
  ];
  const dirRgs: RawRgRow[] = [
    {
      subscriptionId: 'sub-curated',
      name: 'RG-App',
      tags: { 'Project Owner': 'rg-tag@coforge.com' },
    },
  ];
  const dirRbac: RawRbacRow[] = [
    { subscriptionId: 'sub-curated', scope: '/subscriptions/sub-curated', principalId: 'p-rbac-human', principalType: 'User' },
    { subscriptionId: 'sub-rbac', scope: '/subscriptions/sub-rbac', principalId: 'p-rbac-human', principalType: 'User' },
    { subscriptionId: 'sub-rbac', scope: '/subscriptions/sub-rbac', principalId: 'p-rbac-admin', principalType: 'User' },
    { subscriptionId: 'sub-rbac', scope: '/subscriptions/sub-rbac', principalId: 'p-sp-1', principalType: 'ServicePrincipal' },
    { subscriptionId: 'sub-rbac', scope: '/subscriptions/sub-rbac', principalId: 'p-sp-2', principalType: 'User' },
    { subscriptionId: 'sub-rbac', scope: '/subscriptions/sub-rbac/resourceGroups/RG-Only', principalId: 'p-rg-rbac', principalType: 'Group' },
  ];
  const dirPrincipals = new Map<string, ResolvedPrincipal>([
    ['p-rbac-human', { displayName: 'Human', emailOrUpn: 'rbac-human@coforge.com', odataType: '#microsoft.graph.user' }],
    ['p-rbac-admin', { displayName: 'Central IT', emailOrUpn: 'central-it@coforge.com', odataType: '#microsoft.graph.user' }],
    ['p-sp-1', { displayName: 'SP1', emailOrUpn: 'sp1@coforge.com', odataType: '#microsoft.graph.servicePrincipal' }],
    ['p-sp-2', { displayName: 'SP2', emailOrUpn: 'sp2@coforge.com', odataType: '#microsoft.graph.servicePrincipal' }],
    ['p-rg-rbac', { displayName: 'RG Group', emailOrUpn: 'rg-group@coforge.com', odataType: '#microsoft.graph.group' }],
  ]);

  const ownerDir = buildAzureSubscriptionOwnerDirectory(dirSubs, dirRgs, dirRbac, dirPrincipals);
  const rbacEntry = ownerDir.get('sub-rbac')!;
  assert.deepEqual(rbacEntry.rbacSubOwnerEmails, ['rbac-human@coforge.com', 'central-it@coforge.com']);
  assert.deepEqual(rbacEntry.rbacRgOwnerEmailsByRg.get('rg-only'), ['rg-group@coforge.com']);

  // 5. Hybrid Recipient Waterfall:
  // (a) Curated union: Manual + Azure ARM contacts + RG/Sub Tags, WITHOUT pulling RBAC Owners
  const curatedRes = resolveAzureAlertRecipients({
    subscriptionId: '/subscriptions/sub-curated',
    subscriptionName: 'Curated Sub',
    resourceGroup: 'RG-App',
    budgetContactEmails: '["arm-contact@coforge.com", "manual@coforge.com"]',
    manualAzureBudgets: [
      {
        accountId: 'sub-curated',
        accountName: 'Curated Sub',
        alertEmail: 'manual@coforge.com',
        contactName: 'Manual Lead',
        isActive: true,
      },
    ],
    ownerDirectory: ownerDir,
    fallbackEmails: ['backup@coforge.com'],
  });
  assert.equal(curatedRes.source, 'curated');
  assert.equal(curatedRes.usedFallback, false);
  assert.equal(curatedRes.contactName, 'Manual Lead');
  assert.deepEqual(curatedRes.recipients, [
    'manual@coforge.com',
    'arm-contact@coforge.com',
    'rg-tag@coforge.com',
    'sub-tag@coforge.com',
  ]);
  assert.ok(!curatedRes.recipients.includes('rbac-human@coforge.com'), 'RBAC must NOT merge when curated emails exist');

  // (b) Tier 4 RBAC fallback (with exclude filter and RG preference)
  const rgRbacRes = resolveAzureAlertRecipients({
    subscriptionId: 'sub-rbac',
    subscriptionName: 'RBAC Only Sub',
    resourceGroup: 'RG-Only',
    ownerDirectory: ownerDir,
    fallbackEmails: ['backup@coforge.com'],
  });
  assert.equal(rgRbacRes.source, 'rbac_rg_owner');
  assert.equal(rgRbacRes.usedFallback, false);
  assert.deepEqual(rgRbacRes.recipients, ['rg-group@coforge.com']);

  const subRbacRes = resolveAzureAlertRecipients({
    subscriptionId: 'sub-rbac',
    subscriptionName: 'RBAC Only Sub',
    ownerDirectory: ownerDir,
    fallbackEmails: ['backup@coforge.com'],
    rbacExcludeEmails: ['central-it@coforge.com'],
  });
  assert.equal(subRbacRes.source, 'rbac_sub_owner');
  assert.equal(subRbacRes.usedFallback, false);
  assert.deepEqual(subRbacRes.recipients, ['rbac-human@coforge.com']);

  // (c) Tier 5 Backup fallback
  const fallbackRes = resolveAzureAlertRecipients({
    subscriptionId: 'sub-empty',
    subscriptionName: 'Cross Tenant Sub',
    ownerDirectory: ownerDir,
    fallbackEmails: ['backup@coforge.com'],
  });
  assert.equal(fallbackRes.source, 'fallback');
  assert.equal(fallbackRes.usedFallback, true);
  assert.deepEqual(fallbackRes.recipients, ['backup@coforge.com']);

  // (d) CC & Fallback env resolution
  assert.deepEqual(resolveGlobalAlertCcEmails('finops-cc@coforge.com; alerts@coforge.com'), [
    'finops-cc@coforge.com',
    'alerts@coforge.com',
  ]);
  assert.deepEqual(resolveAzureFallbackEmails('ops-fallback@coforge.com'), ['ops-fallback@coforge.com']);

  // 6. Corporate sister-domain email aliasing (@coforge.com <-> @encora.com <-> @coforgetech.com)
  const rajivAliases = expandCorporateEmailAliases('Rajiv.Khanayat@coforge.com');
  assert.equal(rajivAliases.has('rajiv.khanayat@coforge.com'), true);
  assert.equal(rajivAliases.has('rajiv.khanayat@encora.com'), true);
  assert.equal(rajivAliases.has('rajiv.khanayat@coforgetech.com'), true);
  assert.equal(rajivAliases.has('rajiv.khanayat@niit-tech.com'), true);
  assert.equal(rajivAliases.has('other.user@encora.com'), false);

  // Non-corporate domains must NOT expand to corporate domains
  const externalAliases = expandCorporateEmailAliases('user@gmail.com');
  assert.deepEqual(Array.from(externalAliases), ['user@gmail.com']);

  // 7. Display owner resolution (WBS, Graph displayName, generic DL skip, shared-admin ranking, RG isolation)
  assert.equal(formatOwnerNameFromEmail('nitesh.1.sharma@coforge.com'), 'Nitesh Sharma');
  assert.equal(formatOwnerNameFromEmail('anand.shankar@coforge.com'), 'Anand Shankar');
  assert.equal(isGenericAlertEmail('gbl-aws-emailalerts@coforge.com'), true);
  assert.equal(isGenericAlertEmail('shruti.bansal@coforge.com'), false);

  const dispSubs: RawSubRow[] = [
    {
      subscriptionId: 'sub-tag',
      name: 'Tagged Sub',
      tags: {
        Owner: 'anand.shankar@coforge.com',
        'WBS Code': '14090-CIMS-SZ4-INVT',
      },
    },
    {
      subscriptionId: 'sub-sibling',
      name: 'Momentum(sandboxes)',
      tags: { 'Project Code': '15350-1' },
    },
    {
      subscriptionId: 'sub-rbac-shared',
      name: 'Zscaler for Users',
      tags: {},
    },
    {
      subscriptionId: 'sub-plain',
      name: 'Plain Tag Sub',
      tags: { 'Owner Name': 'Ranjith Dandala', POC: 'Unassigned' },
    },
    {
      subscriptionId: 'sub-placeholder',
      name: 'Placeholder Sub',
      tags: { Owner: 'Unassigned' },
    },
    {
      subscriptionId: 'sub-dl-only',
      name: 'DL Only Sub',
      tags: {},
    },
  ];
  const dispRgs: RawRgRow[] = [
    {
      subscriptionId: 'sub-sibling',
      name: 'rg-u-shreya.6.gupta',
      tags: { Owner: 'shreya.6.gupta@coforge.com' },
    },
  ];
  const dispRbac: RawRbacRow[] = [
    { subscriptionId: 'sub-rbac-shared', scope: '/subscriptions/sub-rbac-shared', principalId: 'p-shared-admin', principalType: 'User' },
    { subscriptionId: 'sub-rbac-shared', scope: '/subscriptions/sub-rbac-shared', principalId: 'p-dedicated-rbac', principalType: 'User' },
    { subscriptionId: 'sub-tag', scope: '/subscriptions/sub-tag', principalId: 'p-shared-admin', principalType: 'User' },
    { subscriptionId: 'sub-plain', scope: '/subscriptions/sub-plain', principalId: 'p-shared-admin', principalType: 'User' },
  ];
  const dispPrincipals = new Map<string, ResolvedPrincipal>([
    ['p-shared-admin', { displayName: 'Adarsh Gupta', emailOrUpn: 'adarsh.1.gupta@coforge.com', odataType: '#microsoft.graph.user' }],
    ['p-dedicated-rbac', { displayName: 'Sachin Makhija', emailOrUpn: 'sachin.makhija@coforge.com', odataType: '#microsoft.graph.user' }],
    ['p-anand', { displayName: 'Anand Shankar', emailOrUpn: 'anand.shankar@coforge.com', odataType: '#microsoft.graph.user' }],
    ['p-ankit', { displayName: 'Ankit Agarwal', emailOrUpn: 'ankit.a@coforge.com', odataType: '#microsoft.graph.user' }],
  ]);

  const dispDir = buildAzureSubscriptionOwnerDirectory(dispSubs, dispRgs, dispRbac, dispPrincipals);
  const tagDirEntry = dispDir.get('sub-tag')!;
  assert.equal(tagDirEntry.wbsCode, '14090-CIMS-SZ4-INVT');
  assert.equal(tagDirEntry.displayNameByEmail?.get('anand.shankar@coforge.com'), 'Anand Shankar');
  assert.equal(tagDirEntry.subCountByEmail?.get('adarsh.1.gupta@coforge.com'), 3);
  assert.equal(dispDir.get('sub-plain')?.subOwnerTagName, 'Ranjith Dandala');
  assert.equal(dispDir.get('sub-placeholder')?.subOwnerTagName, null);

  // (a) Generic DL budget contact skips to subscription owner tag + Graph display name + WBS
  assert.deepEqual(
    resolveAzureOwnerDisplay({
      subscriptionId: 'sub-tag',
      subscriptionName: 'Tagged Sub',
      budgetContactEmails: '["gbl-aws-emailalerts@coforge.com"]',
      ownerDirectory: dispDir,
    }),
    {
      ownerName: 'Anand Shankar',
      ownerEmail: 'anand.shankar@coforge.com',
      wbsCode: '14090-CIMS-SZ4-INVT',
    }
  );

  // (b) Sibling subscription-scoped budget resolves monthly-cap-peak-avg; RG sandbox budgets do NOT bleed upward
  const syncedSiblings: AzureBudgetContactRow[] = [
    {
      subscriptionId: 'sub-sibling',
      subscriptionName: 'Momentum(sandboxes)',
      scopeType: 'RESOURCE_GROUP',
      resourceGroup: 'rg-u-shreya.6.gupta',
      contactEmails: '["shreya.6.gupta@coforge.com"]',
      status: 'BUDGETED',
      amount: 100,
    },
    {
      subscriptionId: 'sub-sibling',
      subscriptionName: 'Momentum(sandboxes)',
      scopeType: 'SUBSCRIPTION',
      resourceGroup: null,
      contactEmails: '["adarsh.1.gupta@coforge.com", "ankit.a@coforge.com"]',
      status: 'BUDGETED',
      amount: 5000,
    },
  ];
  assert.deepEqual(
    resolveAzureOwnerDisplay({
      subscriptionId: 'sub-sibling',
      subscriptionName: 'Momentum(sandboxes)',
      budgetContactEmails: '["gbl-aws-emailalerts@coforge.com"]',
      syncedAzureBudgets: syncedSiblings,
      ownerDirectory: dispDir,
      sharedAdminThreshold: 3,
    }),
    {
      ownerName: 'Ankit Agarwal',
      ownerEmail: 'ankit.a@coforge.com',
      wbsCode: '15350-1',
    }
  );

  // (c) RG-scoped budget resolves from same-RG contact/tag before subscription-level fallback
  assert.deepEqual(
    resolveAzureOwnerDisplay({
      subscriptionId: 'sub-sibling',
      subscriptionName: 'Momentum(sandboxes)',
      resourceGroup: 'rg-u-shreya.6.gupta',
      budgetContactEmails: null,
      syncedAzureBudgets: syncedSiblings,
      ownerDirectory: dispDir,
    }),
    {
      ownerName: 'Shreya Gupta',
      ownerEmail: 'shreya.6.gupta@coforge.com',
      wbsCode: '15350-1',
    }
  );

  // (d) Shared admin deprioritized vs dedicated RBAC owner, but used when sole owner
  assert.deepEqual(
    resolveAzureOwnerDisplay({
      subscriptionId: 'sub-rbac-shared',
      subscriptionName: 'Zscaler for Users',
      budgetContactEmails: '["gbl-aws-emailalerts@coforge.com"]',
      ownerDirectory: dispDir,
      sharedAdminThreshold: 3,
    }),
    {
      ownerName: 'Sachin Makhija',
      ownerEmail: 'sachin.makhija@coforge.com',
      wbsCode: null,
    }
  );
  // Make sure SHARED_ADMIN_SUB_THRESHOLD is 15 and shared admin still works as sole fallback
  assert.equal(SHARED_ADMIN_SUB_THRESHOLD, 15);
  assert.deepEqual(
    resolveAzureOwnerDisplay({
      subscriptionId: 'sub-placeholder',
      subscriptionName: 'Placeholder Sub',
      ownerDirectory: dispDir,
    }),
    {
      ownerName: null,
      ownerEmail: null,
      wbsCode: null,
    }
  );

  // (e) Plain-text owner tag fallback when no curated email exists
  assert.deepEqual(
    resolveAzureOwnerDisplay({
      subscriptionId: 'sub-plain',
      subscriptionName: 'Plain Tag Sub',
      ownerDirectory: dispDir,
    }),
    {
      ownerName: 'Ranjith Dandala',
      ownerEmail: null,
      wbsCode: null,
    }
  );

  // (f) Generic DL only with no other owner returns null (not "Gbl Aws Emailalerts")
  assert.deepEqual(
    resolveAzureOwnerDisplay({
      subscriptionId: 'sub-dl-only',
      subscriptionName: 'DL Only Sub',
      budgetContactEmails: '["gbl-aws-emailalerts@coforge.com"]',
      ownerDirectory: dispDir,
    }),
    {
      ownerName: null,
      ownerEmail: null,
      wbsCode: null,
    }
  );

  console.log('✅ accountOwnershipService self-check passed!');
}

runSelfCheck();
