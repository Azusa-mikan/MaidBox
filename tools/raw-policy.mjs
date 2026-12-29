const protocol = 'Protocol, update synchronization, or data-center state is owned by the host';
const credentials = 'Credentials, identity verification, authorization, or session state is not bridged';
const payment = 'Payments, Stars spending, staking, or wallet capabilities are not bridged';
const transfer = 'Raw file transport bypasses the host media and frame limits';
const externallySigned = 'External authorization, signed WebView URLs, or integration tokens are not bridged';
const encrypted = 'Encrypted sessions and key material are not bridged';

export function requestExclusion(name) {
  const [ns, method] = name.split('.');
  if (!method || ['updates', 'toncenter'].includes(ns)) return protocol;
  if (['wallet', 'payments', 'smsjobs', 'fragment'].includes(ns)) return payment;
  if (ns === 'auth') return credentials;
  if (ns === 'upload') return transfer;
  if (/(?:paid|payment|stars|stargift|onchain|invoice|shipping|checkout|starRef)/i.test(method) ||
      ['messages.toggleSuggestedPostApproval', 'channels.checkSearchPostsFlood', 'premium.applyBoost'].includes(name)) return payment;
  if (/(?:report|discard|request|accept|send|read|upload|set).*Encrypt|^getDhConfig$/i.test(method)) return encrypted;
  if (/webView|urlAuth|botWidget|profileWidget|widgetData|widgetPublicData/i.test(method)) return externallySigned;
  if (ns === 'account' && /(?:pass(?:word|key)|auth|secureValue|phoneCode|^changePhone$|confirmPhone|verifyPhone|verifyEmail|takeout|signIn|registerDevice|deviceLocked|deleteAccount|contentSettings|connectedBot|botBusinessConnection|confirmBotConnection)/i.test(method) ||
      ['users.setSecureValueErrors', 'bots.exportBotToken', 'bots.createBot', 'bots.getAccessSettings', 'bots.editAccessSettings',
        'contacts.exportContactToken', 'contacts.importContactToken', 'messages.editChatCreator'].includes(name)) return credentials;
  if (ns === 'phone' && /(?:^getCallConfig$|^(request|accept|confirm|received|discard)Call$|callDebug|setCallRating|signaling|conference|chainBlocks|stream|callLog|^joinGroupCall(?:Presentation)?$|^leaveGroupCallPresentation$)/i.test(method)) return encrypted;
  if (ns === 'help' && /^(getConfig|getNearestDc|getAppUpdate|getCdnConfig|setBotUpdatesStatus|saveAppLog|getPassportConfig|getAppConfig|getUserInfo|editUserInfo|getTermsOfServiceUpdate|acceptTermsOfService)$/.test(method)) return protocol;
  if (name === 'messages.getSplitRanges' || name === 'messages.receivedQueue') return protocol;
  if (name === 'bots.sendCustomRequest' || name === 'bots.answerWebhookJSONQuery' || name === 'bots.checkDownloadFileParams') return externallySigned;
  return null;
}

const outputKind = /^(?:auth\.|payments\.|wallet\.|toncenter\.|upload\.|updates\.|secure|encrypted|input|authorization$|password|passkey|sensitive|phone\.PhoneCall|phoneCall$|groupCallStream|webView(?:Result|MessageSent)|urlAuth|dataJSON$|invoice|payment|stars(?:Amount|Revenue|Transaction|Subscription)|starGift|savedStarGift|premiumGift|bankCard|account\.(?:Authorization|WebAuthorization|BotBusinessConnection)|config$|dcOption|cdn)/i;
const inputKind = /^(?:auth\.|payments\.|wallet\.|toncenter\.|upload\.|updates\.|secure|encrypted|password|passkey|authorization$|Input(?:Encrypted|CheckPassword|Secure|StorePayment|PaymentCredentials|Invoice|SavedStarGift|Collectible|FileLocation|WebFileLocation)|invoice|stars(?:Amount|Revenue|Transaction|Subscription)|starGift|payment|bankCard|phoneCallProtocol|phoneConnection)/i;
const blockedVariant = /^(?:InputMedia(?:Invoice|PaidMedia|StakeDice|Widget|WidgetId)|(?:Input)?BotInline(?:Result|Message).*Invoice|InputPayment.*|InputStickerSet(?:Ton|Premium)Gifts|(?:MessageMedia|MessageAction)(?:Invoice|Payment.*|PaidMedia|StarGift.*|GiftPremium|StakeDice|Widget.*|SuggestedPost.*)|(?:Update|KeyboardButton)(?:.*(?:Login|Auth|WebView|Wallet|Invoice|Payment|Stars|StarGift|Encrypted|BotBusinessConnect).*)|(?:UpdateBotNewBusinessMessage|UpdateBotEditBusinessMessage|UpdateBotDeleteBusinessMessage))$/i;
const privateField = /(?:accessHash|authKey|authenticator|fileReference|fileToken|fileKey|encryption|encrypted|(?:login|auth|api|security|request|payment|integrity|google|firebase|bot|logout|futureAuth)Token|password|secret|credential|privateKey|publicKey|keyFingerprint|challenge|^iv$|^nonce|^key$|^keys$|^seed$|^apiHash$|^phoneCode|^signature$|^connectionId$|^rtmp|^fileHash$|^senderKey$|^authData$)/i;
const spendingField = /(?:^allowPaid|^paidEnabled$|^forPaidReactions$|PaidStars$|^sendPaidMessagesStars$|^paidSuggestedPost|^suggestedPost$|^chargePaid|^prepaid|^stake|^spend|^tonAmount$|^starsAmount$|^providerToken$|^invoice|^payment)/i;
const outputLink = /(?:URL|Url|uri|link)$/;
const privateUpdate = /(?:Authorization|LoginToken|SentPhoneCode|NewBotConnection|UserPhone|ServiceNotification|Encrypt|DcOptions|Config$|PtsChanged|CallConnection|CallChainBlocks|PhoneCall|BotWebhook|BotShipping|BotPrecheckout|BusinessBotCallback|BotPurchased|PaidReaction|NoPaidException|MessageExtendedMedia|Wallet|Stars|StarGift|SmsJob|Widget)/i;
const safeToken = new Set(['stats.LoadAsyncGraph.token', 'StatsGraphAsync.token', 'StatsGraph.zoomToken']);
const publicKeys = new Set(['account.GetPrivacy.key', 'account.SetPrivacy.key', 'langpack.GetStrings.keys', 'UpdatePrivacy.key']);
const safeBytes = new Set([
  'messages.GetBotCallbackAnswer.data', 'ephemeral.GetCallbackAnswer.data', 'KeyboardButtonCallback.data',
  'messages.SendVote.options', 'messages.GetPollVotes.option', 'messages.DeletePollAnswer.option',
  'messages.Report.option', 'messages.ReportSponsoredMessage.option', 'stories.Report.option', 'ephemeral.ReportMessage.option',
  'messages.ViewSponsoredMessage.randomId', 'messages.ClickSponsoredMessage.randomId', 'messages.ReportSponsoredMessage.randomId',
  'SponsoredMessage.randomId', 'SponsoredPeer.randomId', 'messages.GetDocumentByHash.sha256',
  'MessagePeerVote.option', 'MessagePeerVoteMultiple.options', 'PollAnswer.option', 'PollAnswerVoters.option',
  'messages.ReportResultChooseOption.options', 'MessageReportOption.option',
  'UpdateBotCallbackQuery.data', 'UpdateInlineBotCallbackQuery.data', 'UpdateEphemeralBotCallbackQuery.data',
  'UpdateMessagePollVote.options',
]);

export function kindExclusion(kind, direction) {
  if (kind === 'InputBotInlineMessageID') return null;
  if (/^(?:UserWallet|PrepaidGiveaway)$/i.test(kind) || (direction === 'input' ? inputKind : outputKind).test(kind)) {
    return 'Sensitive or unsupported Telegram type';
  }
  return null;
}

export function variantExclusion(row, direction) {
  if (row.result === 'Update' && privateUpdate.test(row.name)) {
    return 'Sensitive system, authentication, funding, or integration update is not bridged';
  }
  if (blockedVariant.test(row.name) || /WebView|UrlAuth|Wallet|^Prepaid|Payment|Invoice/i.test(row.name)) {
    return 'Funding, authorization, or external integration variant is not bridged';
  }
  if (direction === 'input' && row.result === 'InputFile') return 'Use an opaque event-scoped handle from SDK media upload';
  if (direction === 'input' && row.result === 'InputBotInlineMessageID') return 'Use an event-scoped inline message reference';
  return null;
}

export function fieldExclusion(row, field, direction) {
  const path = `${row.fullName}.${field.name}`;
  if (['__proto__', 'prototype', 'constructor', 'ref', '_'].includes(field.name)) return 'Reserved bridge metadata';
  if (row.result === 'InputBotInlineMessageID' && !row.isFunction) return 'Opaque inline message handle; native fields stay at the host';
  if (spendingField.test(field.name)) return payment;
  if (!publicKeys.has(path) && (privateField.test(field.name) || /token|authorization/i.test(field.name) && !safeToken.has(path))) return credentials;
  if (direction === 'output' && (field.name === 'phone' && row.name === 'User' ||
      outputLink.test(field.name) && /WebView|UrlAuth|DigitalCredential|PhoneCall|Authorization/i.test(row.name))) return credentials;
  if (field.type === 'bytes' && !safeBytes.has(path)) return 'Binary field is not an approved application byte value';
  return kindExclusion(field.type, direction);
}
