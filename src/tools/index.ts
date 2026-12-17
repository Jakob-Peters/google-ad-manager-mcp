import type { GamTool } from "./registry.js";
import type { ZodRawShape } from "zod";
import { networkInfoTool } from "./network.js";
import { geoLookupTool } from "./geo.js";
import { reportMetadataTool } from "./report-metadata.js";
import { forecastAvailabilityTool, forecastExistingLineItemTool, forecastDeliveryTool } from "./forecast.js";
import { runReportTool } from "./report.js";
import { adUnitTreeTool } from "./inventory.js";
import { targetingKeysTool, targetingValuesTool, audienceSegmentsTool } from "./targeting.js";
import { findLineItemsTool, getLineItemTool } from "./lineitems.js";
import { findOrdersTool, getOrderTool } from "./orders.js";
import { checkPacingTool } from "./pacing.js";
import { teamsTool, usersTool } from "./people.js";
import { lineItemCreativesTool } from "./creatives-lica.js";
import { pqlQueryTool } from "./pql.js";
import { changeHistoryTool } from "./change-history.js";
import { diagnoseLineItemTool, diagnoseOrderTool } from "./diagnose.js";
import { adsTxtDiagnosticsTool, creativeTemplatesTool } from "./misc-inventory.js";
import { getAdUnitTool, findPlacementsTool, adUnitSizesTool } from "./inventory-detail.js";
import { companiesTool } from "./companies.js";
import { findAdvertiserTool } from "./advertiser.js";
import { submitFeedbackTool } from "./feedback.js";
import { findCreativesTool, yieldGroupsTool } from "./creatives-yield.js";
import { savedReportsTool } from "./saved-reports.js";
import { findProposalsTool, getProposalTool } from "./proposals.js";
import { privateAuctionsTool, labelsTool } from "./auctions-labels.js";
import { pricingRulesTool } from "./pricing-rules.js";
import { sitesTool, childPublishersTool, mobileAppsTool } from "./mcm.js";
import { trafficDataTool } from "./traffic.js";
import { forecastAdjustmentsTool, lineItemTemplatesTool } from "./forecast-config.js";
import { technologyTargetsTool } from "./technology.js";
import { videoContentTool, cmsMetadataTool, adRulesTool, taxonomyCategoriesTool } from "./video.js";
import { creativeConfigTool, programmaticBuyersTool, adReviewCenterTool } from "./creative-config.js";
import { adminConfigTool, suggestedAdUnitsTool } from "./admin-config.js";

/**
 * The tool catalog — the single list the server registers and the smoke
 * harness enumerates. Adding a tool means one edit here, not two.
 */
export const ALL_TOOLS: Array<GamTool<ZodRawShape>> = [
  networkInfoTool,
  geoLookupTool,
  reportMetadataTool,
  forecastAvailabilityTool,
  forecastExistingLineItemTool,
  forecastDeliveryTool,
  runReportTool,
  adUnitTreeTool,
  targetingKeysTool,
  targetingValuesTool,
  audienceSegmentsTool,
  findLineItemsTool,
  getLineItemTool,
  findOrdersTool,
  getOrderTool,
  checkPacingTool,
  teamsTool,
  usersTool,
  lineItemCreativesTool,
  pqlQueryTool,
  changeHistoryTool,
  diagnoseLineItemTool,
  getAdUnitTool,
  findPlacementsTool,
  adUnitSizesTool,
  companiesTool,
  findAdvertiserTool,
  submitFeedbackTool,
  findCreativesTool,
  yieldGroupsTool,
  savedReportsTool,
  findProposalsTool,
  getProposalTool,
  privateAuctionsTool,
  pricingRulesTool,
  labelsTool,
  sitesTool,
  childPublishersTool,
  mobileAppsTool,
  trafficDataTool,
  forecastAdjustmentsTool,
  lineItemTemplatesTool,
  technologyTargetsTool,
  videoContentTool,
  cmsMetadataTool,
  adRulesTool,
  taxonomyCategoriesTool,
  creativeConfigTool,
  programmaticBuyersTool,
  adReviewCenterTool,
  adminConfigTool,
  suggestedAdUnitsTool,
  diagnoseOrderTool,
  adsTxtDiagnosticsTool,
  creativeTemplatesTool,
];
