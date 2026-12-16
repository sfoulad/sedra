import { Module } from "@medusajs/framework/utils"
import OnboardingModuleService from "./service"

/** Merchant onboarding, verified phone numbers, business verification, registry cache, onboarding policy and SMS usage counters. */
export const ONBOARDING_MODULE = "foulad_onboarding"

export default Module(ONBOARDING_MODULE, { service: OnboardingModuleService })
