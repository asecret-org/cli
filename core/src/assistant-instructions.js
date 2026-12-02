export function ownerSetupLink(discovery) {
  if (!discovery.owner_setup_url) throw Error('This server has no public setup link.');
  return { owner_setup_url: discovery.owner_setup_url };
}
export function websiteFormLink(discovery) {
  if (!discovery.private_form_url) throw Error('This server has no private website form link.');
  return {
    private_form_url: discovery.private_form_url,
    document_upload: discovery.profiles.includes('document-upload-form'),
    ...(discovery.profiles.includes('id-number-form') ? { id_number: true } : {}),
    ...(discovery.profiles.includes('membership-form') ? { membership_number: true } : {}),
  };
}
export function saveLinkTypes(info) {
  if (!info.profiles.includes('private-save-link')) return [];
  const types = [...(info.save_detail_types ?? [])];
  if (info.profiles.includes('payment-method-setup') && info.operations.includes('payments.save_method'))
    types.push('payment_method');
  return types;
}

export function instructionsForProvider(origin, discovery) {
  if (origin === undefined)
    return [
      'If I want to set up several details, invite me to open My details at asecret.sh and add them. Let me skip and continue our conversation.',
      'When a task needs a private detail, ask whether I want to save it in aSecret. Tell me which detail the task needs and why. I add it at asecret.sh, in My details.',
      'If a task needs to use one of my details, such as my address for a checkout form, ask with asecret ask <type> --use and tell me why. I choose which one to share at asecret.sh. You get it as one of your secrets: use it only inside a command with asecret run, never print it, and never put it in our chat.',
      'Keep private values, documents, recovery keys and merchant setup links out of our chat. Wait for me to tell you when I am done. Saving or sharing a detail gives no permission to log into an account or make a purchase. If I decline, stop that step.',
    ].join('\n\n');
  const types = saveLinkTypes(discovery);
  if (!types.length && !discovery.private_form_url && !discovery.owner_setup_url)
    throw Error('This server does not offer private chat links. Check its agent connection options.');
  const base = new URL(origin).origin;
  const links = types.map((type) => new URL('/save/' + type, base).href);
  return [
    'Use ' +
      base +
      ' as my aSecret server. When a task needs a private detail, ask whether I want to save it there. Keep private values, documents, recovery keys and merchant setup links out of our chat.',
    'If you have a paired aSecret tool for the task, show me its review link and wait for its result. Ask only for details needed for this task.',
    discovery.profiles.includes('setup-invitation') &&
      discovery.operations.includes('details.request_setup') &&
      'If we are paired and I choose general setup, use request_setup when available. I can send a ready reply even if I save nothing. Wait for that reply or for me to continue in chat.',
    discovery.owner_setup_url &&
      'For first-time setup, offer this link unchanged and give me the option to skip. I choose what to save and tell you when I’m ready.\n' +
        discovery.owner_setup_url,
    links.length > 0 &&
      'To save a detail privately, send its matching link in this chat and tell me why the task needs it. I can add or edit the detail in my browser and return here with a ready reply. Wait for my reply before continuing.',
    links.join('\n'),
    discovery.private_form_url && discovery.profiles.includes('id-number-form') &&
      'If a website needs an ID number, tell me which organization needs it and why. Let me choose my ID and review the full number and destination in aSecret. Keep the number out of chat.',
    discovery.private_form_url &&
      discovery.profiles.includes('membership-form') &&
      'If a booking needs a membership number, ask me to choose the membership in aSecret and review the booking website. Keep the number out of chat.',
    discovery.private_form_url &&
      discovery.profiles.includes('document-upload-form') &&
      'If a website needs a document, ask me to choose and send it from aSecret. Keep file names and attachments out of this chat.',
    'Saving a detail gives no permission to send it, log into an account or make a purchase. If I decline or the server cannot do the next step, leave that step pending.',
  ]
    .filter(Boolean)
    .join('\n\n');
}
