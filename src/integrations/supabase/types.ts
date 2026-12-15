export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "13.0.5"
  }
  public: {
    Tables: {
      ai_usage_stats: {
        Row: {
          analysis_type: string
          audio_seconds: number | null
          created_at: string
          entry_id: string | null
          id: string
          input_tokens: number | null
          model_used: string | null
          output_tokens: number | null
          thinking_tokens: number | null
          user_id: string
        }
        Insert: {
          analysis_type: string
          audio_seconds?: number | null
          created_at?: string
          entry_id?: string | null
          id?: string
          input_tokens?: number | null
          model_used?: string | null
          output_tokens?: number | null
          thinking_tokens?: number | null
          user_id: string
        }
        Update: {
          analysis_type?: string
          audio_seconds?: number | null
          created_at?: string
          entry_id?: string | null
          id?: string
          input_tokens?: number | null
          model_used?: string | null
          output_tokens?: number | null
          thinking_tokens?: number | null
          user_id?: string
        }
        Relationships: []
      }
      dropbox_journals: {
        Row: { user_id: string; account_id: string }
        Insert: { user_id: string; account_id: string }
        Update: { account_id?: string }
        Relationships: []
      }
      profiles: {
        Row: {
          created_at: string
          display_name: string | null
          email: string
          encryption_setup_complete: boolean | null
          id: string
          storage_provider: string | null
          updated_at: string
        }
        Insert: {
          created_at?: string
          display_name?: string | null
          email: string
          encryption_setup_complete?: boolean | null
          id: string
          storage_provider?: string | null
          updated_at?: string
        }
        Update: {
          created_at?: string
          display_name?: string | null
          email?: string
          encryption_setup_complete?: boolean | null
          id?: string
          storage_provider?: string | null
          updated_at?: string
        }
        Relationships: []
      }
      subscriptions: {
        Row: {
          apple_original_transaction_id: string | null
          apple_product_id: string | null
          created_at: string
          current_period_end: string | null
          current_period_start: string | null
          google_base_plan_id: string | null
          google_product_id: string | null
          google_purchase_token: string | null
          has_used_trial: boolean
          id: string
          is_pro: boolean | null
          last_provider_event_at: string | null
          last_provider_event_id: string | null
          plan_name: string | null
          provider: Database["public"]["Enums"]["subscription_provider"] | null
          revenuecat_app_user_id: string | null
          stripe_customer_id: string | null
          stripe_subscription_id: string | null
          subscription_status: string | null
          updated_at: string
          user_id: string
        }
        Insert: {
          apple_original_transaction_id?: string | null
          apple_product_id?: string | null
          created_at?: string
          current_period_end?: string | null
          current_period_start?: string | null
          google_base_plan_id?: string | null
          google_product_id?: string | null
          google_purchase_token?: string | null
          has_used_trial?: boolean | null
          id?: string
          is_pro?: boolean | null
          last_provider_event_at?: string | null
          last_provider_event_id?: string | null
          plan_name?: string | null
          provider?: Database["public"]["Enums"]["subscription_provider"] | null
          revenuecat_app_user_id?: string | null
          stripe_customer_id?: string | null
          stripe_subscription_id?: string | null
          subscription_status?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          apple_original_transaction_id?: string | null
          apple_product_id?: string | null
          created_at?: string
          current_period_end?: string | null
          current_period_start?: string | null
          google_base_plan_id?: string | null
          google_product_id?: string | null
          google_purchase_token?: string | null
          has_used_trial?: boolean | null
          id?: string
          is_pro?: boolean | null
          last_provider_event_at?: string | null
          last_provider_event_id?: string | null
          plan_name?: string | null
          provider?: Database["public"]["Enums"]["subscription_provider"] | null
          revenuecat_app_user_id?: string | null
          stripe_customer_id?: string | null
          stripe_subscription_id?: string | null
          subscription_status?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      get_ai_usage_summary: {
        Args: {
          p_start_of_month: string
          p_start_of_week: string
          p_start_of_year: string
          p_user_id: string
        }
        Returns: {
          is_pro: boolean
          monthly_dream_failed_count: number
          monthly_dream_reflection_count: number
          monthly_entry_count: number
          monthly_tags_count: number
          monthly_title_count: number
          monthly_transcription_seconds: number
          weekly_dream_patterns_count: number
          weekly_trend_count: number
          yearly_entry_count: number
          yearly_trend_count: number
        }[]
      }
    }
    Enums: {
      subscription_provider: "stripe" | "apple" | "google"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {},
  },
} as const
